import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { FeatureCollection } from "geojson";
import {
  canRankLayerFeatures,
  clearVectorDatasets,
  featureCollectionToGeoArrow,
  popupNumericValue,
  popupRankOrder,
  popupRanksFields,
  rankPopupRowSets,
  rankPopupRows,
  registerVectorDataset,
  resolvePopupRows,
  type FieldVisibility,
  type LayerPopupConfig,
  type PopupFieldConfig,
  type PopupRank,
  type VectorDataLayerLike,
} from "@geolibre/core";

// Rank in popups: a number field of a layer's popup can say where the clicked
// feature's value stands among the layer's features ("2nd highest of 5").
// These cover the counting; tests/popup-rank-display.test.ts covers what the
// popup prints.

afterEach(() => {
  clearVectorDatasets();
});

/** A point collection holding one feature per property record. */
function collection(rows: Array<Record<string, unknown> | null>): FeatureCollection {
  return {
    type: "FeatureCollection",
    features: rows.map((properties, index) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [index, 0] },
      properties,
    })),
  };
}

const TOWNS = [
  { name: "Alder", residents: 900 },
  { name: "Birch", residents: 4200 },
  { name: "Cedar", residents: 150 },
  { name: "Dogwood", residents: 2600 },
  { name: "Elm", residents: 75 },
];
const DOGWOOD = TOWNS[3];

function popupRanking(order: PopupFieldConfig["rank"]): LayerPopupConfig {
  return { fields: [{ field: "name" }, { field: "residents", kind: "number", rank: order }] };
}
const HIGHEST = popupRanking("highest");
const LOWEST = popupRanking("lowest");

/** Each ranked field's standing for one feature, worked out the way the popup does. */
function standings(
  properties: Record<string, unknown>,
  layer: VectorDataLayerLike | null | undefined,
  popup: LayerPopupConfig = HIGHEST,
  fieldVisibility?: Record<string, FieldVisibility>,
): Map<string, PopupRank> {
  return rankPopupRows(resolvePopupRows(properties, { popup, fieldVisibility }), layer);
}

/** The standing of the `residents` field alone. */
function residents(
  properties: Record<string, unknown>,
  layer: VectorDataLayerLike | null | undefined,
  popup: LayerPopupConfig = HIGHEST,
): PopupRank | undefined {
  return standings(properties, layer, popup).get("residents");
}

describe("the number a popup value holds", () => {
  it("reads numbers and numeric text", () => {
    assert.equal(popupNumericValue(12), 12);
    assert.equal(popupNumericValue(-3.5), -3.5);
    assert.equal(popupNumericValue(0), 0);
    assert.equal(popupNumericValue("42"), 42);
    assert.equal(popupNumericValue(" 7.5 "), 7.5);
    assert.equal(popupNumericValue("1e3"), 1000);
    assert.equal(popupNumericValue(10n), 10);
  });

  it("reads nothing from a missing value or from anything that is not a number", () => {
    for (const value of [
      null,
      undefined,
      "",
      "   ",
      "n/a",
      "12 km",
      true,
      false,
      {},
      [5],
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "Infinity",
    ]) {
      assert.equal(popupNumericValue(value), null, `expected no number in ${String(value)}`);
    }
  });
});

describe("which popup fields rank", () => {
  it("ranks a number field by the order the author chose", () => {
    assert.equal(popupRankOrder({ kind: "number", rank: "highest" }), "highest");
    assert.equal(popupRankOrder({ kind: "number", rank: "lowest" }), "lowest");
    assert.equal(popupRankOrder({ kind: "number" }), undefined);
  });

  it("never ranks another kind of field", () => {
    assert.equal(popupRankOrder({ rank: "highest" }), undefined);
    for (const kind of ["auto", "text", "date", "link", "image"] as const) {
      assert.equal(popupRankOrder({ kind, rank: "highest" }), undefined);
    }
  });

  it("reads an order it does not know as no rank", () => {
    // A hand-edited project can hold anything here.
    for (const rank of ["top", "", true, 1, null, {}]) {
      assert.equal(popupRankOrder({ kind: "number", rank: rank as never }), undefined);
    }
  });

  it("tells a popup that ranks a field from one that ranks none", () => {
    assert.equal(popupRanksFields(HIGHEST), true);
    assert.equal(popupRanksFields(LOWEST), true);
    assert.equal(popupRanksFields({ fields: [{ field: "residents", kind: "number" }] }), false);
    assert.equal(
      popupRanksFields({ fields: [{ field: "residents", kind: "text", rank: "highest" }] }),
      false,
    );
    assert.equal(popupRanksFields({ titleField: "name" }), false);
    assert.equal(popupRanksFields(undefined), false);
    // The config is untrusted JSON: anything that is not a list of field
    // settings ranks nothing rather than throwing.
    for (const fields of [null, "residents", { 0: HIGHEST.fields?.[1] }, [null, "residents", 7]]) {
      assert.equal(popupRanksFields({ fields } as unknown as LayerPopupConfig), false);
    }
  });

  it("puts the order on the ranked field's row and on no other", () => {
    const rows = resolvePopupRows(DOGWOOD, { popup: HIGHEST });
    assert.deepEqual(
      rows.map((row) => [row.field, row.rank]),
      [
        ["name", undefined],
        ["residents", "highest"],
      ],
    );
    assert.equal("rank" in rows[0], false);
  });
});

describe("a value's rank among its layer's features", () => {
  const layer = { geojson: collection(TOWNS) };

  it("counts down from the largest value when the highest is 1st", () => {
    assert.deepEqual(residents(DOGWOOD, layer), {
      order: "highest",
      rank: 2,
      total: 5,
      tied: 0,
      share: 0.8,
    });
  });

  it("counts up from the smallest value when the lowest is 1st", () => {
    // The share is how large the value is, so it does not turn around with the order.
    assert.deepEqual(residents(DOGWOOD, layer, LOWEST), {
      order: "lowest",
      rank: 4,
      total: 5,
      tied: 0,
      share: 0.8,
    });
  });

  it("places the two ends of the layer", () => {
    const largest = TOWNS[1];
    const smallest = TOWNS[4];
    assert.deepEqual([residents(largest, layer)?.rank, residents(largest, layer)?.share], [1, 1]);
    assert.deepEqual(
      [residents(smallest, layer)?.rank, residents(smallest, layer)?.share],
      [5, 0.2],
    );
    assert.equal(residents(largest, layer, LOWEST)?.rank, 5);
    assert.equal(residents(smallest, layer, LOWEST)?.rank, 1);
  });

  it("gives tied values the same place and skips the places they take up", () => {
    const tiedLayer = {
      geojson: collection([
        { residents: 10 },
        { residents: 20 },
        { residents: 20 },
        { residents: 30 },
      ]),
    };
    const place = (value: number, popup: LayerPopupConfig) => {
      const standing = residents({ residents: value }, tiedLayer, popup);
      return [standing?.rank, standing?.tied];
    };
    assert.deepEqual(place(30, HIGHEST), [1, 0]);
    assert.deepEqual(place(20, HIGHEST), [2, 1]);
    assert.deepEqual(place(10, HIGHEST), [4, 0]);
    assert.deepEqual(place(10, LOWEST), [1, 0]);
    assert.deepEqual(place(20, LOWEST), [2, 1]);
    assert.deepEqual(place(30, LOWEST), [4, 0]);
    // Both tied features fill the bar to the same point: three of four values
    // are theirs or smaller.
    assert.equal(residents({ residents: 20 }, tiedLayer)?.share, 0.75);
  });

  it("counts every feature sharing the value as tied", () => {
    const flat = { geojson: collection([{ residents: 5 }, { residents: 5 }, { residents: 5 }]) };
    assert.deepEqual(residents({ residents: 5 }, flat), {
      order: "highest",
      rank: 1,
      total: 3,
      tied: 2,
      share: 1,
    });
  });

  it("leaves features without a number out of the ranking and its total", () => {
    const patchy = {
      geojson: collection([
        { residents: 900 },
        { residents: null },
        { residents: "" },
        { residents: "n/a" },
        { name: "No figure" },
        { residents: true },
        { residents: { estimate: 12 } },
        { residents: Number.NaN },
        { residents: Number.POSITIVE_INFINITY },
        { residents: 4200 },
        { residents: 150 },
      ]),
    };
    assert.deepEqual(residents({ residents: 900 }, patchy), {
      order: "highest",
      rank: 2,
      total: 3,
      tied: 0,
      share: 2 / 3,
    });
  });

  it("skips a feature with no properties", () => {
    const sparse = collection([{ residents: 10 }, null, { residents: 30 }]);
    // A collection read from a file can hold a hole where a feature should be.
    (sparse.features as unknown[]).push(null);
    assert.equal(residents({ residents: 10 }, { geojson: sparse })?.total, 2);
  });

  it("reads numbers stored as text like any other number", () => {
    const text = {
      geojson: collection([{ residents: "900" }, { residents: "4200" }, { residents: 150 }]),
    };
    assert.deepEqual(residents({ residents: "900" }, text), {
      order: "highest",
      rank: 2,
      total: 3,
      tied: 0,
      share: 2 / 3,
    });
  });

  it("gives no rank to a feature whose own value is not a number", () => {
    assert.equal(residents({ name: "No figure", residents: null }, layer), undefined);
    assert.equal(residents({ name: "No figure", residents: "n/a" }, layer), undefined);
    assert.equal(residents({ name: "No figure", residents: "" }, layer), undefined);
  });

  it("gives no rank when the feature is the only one with a number", () => {
    const lone = { geojson: collection([{ residents: 900 }, { residents: null }, {}]) };
    assert.equal(residents({ residents: 900 }, lone), undefined);
    assert.equal(residents({ residents: 900 }, { geojson: collection([]) }), undefined);
  });

  it("keeps the place within the total for a value the layer no longer holds", () => {
    // The popup can outlive an edit: the feature it shows was read before its
    // value changed, so the layer holds no value equal to it.
    const edited = {
      geojson: collection([{ residents: 10 }, { residents: 20 }, { residents: 30 }]),
    };
    assert.deepEqual(residents({ residents: 25 }, edited), {
      order: "highest",
      rank: 2,
      total: 4,
      tied: 0,
      share: 0.75,
    });
    assert.deepEqual(
      [residents({ residents: 99 }, edited)?.rank, residents({ residents: 99 }, edited)?.total],
      [1, 4],
    );
    assert.deepEqual(
      [residents({ residents: 1 }, edited)?.rank, residents({ residents: 1 }, edited)?.total],
      [4, 4],
    );
  });

  it("ranks several fields at once, each by its own order", () => {
    const parcels = {
      geojson: collection([
        { lot: "1", area: 120, vacancy: 0.4 },
        { lot: "2", area: 300, vacancy: 0.1 },
        { lot: "3", area: 80, vacancy: 0.25 },
      ]),
    };
    const popup: LayerPopupConfig = {
      fields: [
        { field: "lot" },
        { field: "area", kind: "number", rank: "highest" },
        { field: "vacancy", kind: "number", rank: "lowest" },
      ],
    };
    const ranks = standings({ lot: "1", area: 120, vacancy: 0.4 }, parcels, popup);
    assert.deepEqual([...ranks.keys()], ["area", "vacancy"]);
    assert.deepEqual([ranks.get("area")?.rank, ranks.get("area")?.order], [2, "highest"]);
    assert.deepEqual([ranks.get("vacancy")?.rank, ranks.get("vacancy")?.order], [3, "lowest"]);
  });

  it("ranks nothing the author did not ask to rank", () => {
    // A layer with no popup design at all, then one with no field list.
    assert.equal(rankPopupRows(resolvePopupRows(DOGWOOD), layer).size, 0);
    assert.equal(standings(DOGWOOD, layer, {}).size, 0);
    assert.equal(
      standings(DOGWOOD, layer, { fields: [{ field: "residents", kind: "number" }] }).size,
      0,
    );
    // The setting is only read for a number field, and only for a known order.
    assert.equal(
      standings(DOGWOOD, layer, { fields: [{ field: "residents", rank: "highest" }] }).size,
      0,
    );
    assert.equal(
      standings(DOGWOOD, layer, {
        fields: [{ field: "residents", kind: "number", rank: "top" as never }],
      }).size,
      0,
    );
  });

  it("never reads a field the author hid", () => {
    for (const visibility of ["hidden", "excluded"] as const) {
      assert.equal(standings(DOGWOOD, layer, HIGHEST, { residents: visibility }).size, 0);
    }
  });

  it("ranks nothing for a layer with no features of its own", () => {
    // Vector tiles, a feature service, a database query: GeoLibre holds no
    // whole to rank the clicked feature against.
    assert.equal(standings(DOGWOOD, {}).size, 0);
    assert.equal(standings(DOGWOOD, null).size, 0);
    assert.equal(standings(DOGWOOD, undefined).size, 0);
    assert.equal(standings(DOGWOOD, { datasetId: "vec-ds-gone" }).size, 0);
  });
});

describe("a layer that holds only part of its features", () => {
  it("ranks nothing on a layer that loads by viewport", () => {
    // An ArcGIS feature layer on the MapLibre map: the features it holds are
    // the ones in view, so a place among them would change with every pan.
    const inView = { geojson: collection(TOWNS), metadata: { viewportLoading: true } };
    assert.equal(canRankLayerFeatures(inView), false);
    assert.equal(standings(DOGWOOD, inView).size, 0);
  });

  it("ranks a layer whose metadata says anything else", () => {
    // `truncated` marks a download that stopped at its feature limit. What
    // loaded is all the map shows and does not change as it moves, so those
    // features are ranked among themselves.
    for (const metadata of [undefined, {}, { viewportLoading: false }, { truncated: true }]) {
      const layer = { geojson: collection(TOWNS), metadata };
      assert.equal(canRankLayerFeatures(layer), true);
      assert.equal(residents(DOGWOOD, layer)?.rank, 2);
    }
  });

  it("has nothing to rank against without a layer", () => {
    assert.equal(canRankLayerFeatures(null), false);
    assert.equal(canRankLayerFeatures(undefined), false);
  });
});

describe("ranking several features of a layer together", () => {
  /** A collection that counts how often its features are walked. */
  function counted(rows: Array<Record<string, unknown> | null>) {
    const { features } = collection(rows);
    const walks = { count: 0 };
    const geojson = {
      type: "FeatureCollection",
      get features() {
        walks.count++;
        return features;
      },
    } as FeatureCollection;
    return { geojson, walks };
  }

  it("gives each feature its own standing, in the order they were asked for", () => {
    const rows = [...TOWNS, { name: "Fir", residents: 2600 }, { name: "Gum", residents: "n/a" }];
    const ranks = rankPopupRowSets(
      rows.map((town) => resolvePopupRows(town, { popup: HIGHEST })),
      { geojson: collection(rows) },
    );
    assert.deepEqual(
      ranks.map((standing) => {
        const place = standing.get("residents");
        return place ? [place.rank, place.total, place.tied] : null;
      }),
      [[4, 6, 0], [1, 6, 0], [5, 6, 0], [2, 6, 1], [6, 6, 0], [2, 6, 1], null],
    );
  });

  it("places values the layer does not hold among the ones it does", () => {
    // Features read just before an edit replaced them: one below every value
    // of the layer, one between two of them, one above them all, and one the
    // layer still holds.
    const ranks = rankPopupRowSets(
      [10, 1000, 99999, 2600].map((count) =>
        resolvePopupRows({ residents: count }, { popup: HIGHEST }),
      ),
      { geojson: collection(TOWNS) },
    );
    assert.deepEqual(
      ranks.map((standing) => {
        const place = standing.get("residents");
        return [place?.rank, place?.total, place?.tied];
      }),
      [
        [6, 6, 0],
        [3, 6, 0],
        [1, 6, 0],
        [2, 5, 0],
      ],
    );
  });

  it("walks the layer once however many features are ranked", () => {
    const { geojson, walks } = counted(TOWNS);
    const ranks = rankPopupRowSets(
      TOWNS.map((town) => resolvePopupRows(town, { popup: HIGHEST })),
      { geojson },
    );
    assert.equal(walks.count, 1);
    assert.deepEqual(
      ranks.map((standing) => standing.get("residents")?.rank),
      [3, 1, 4, 2, 5],
    );
  });

  it("does not walk the layer when no feature has a value to rank", () => {
    const { geojson, walks } = counted(TOWNS);
    const unranked: LayerPopupConfig = { fields: [{ field: "residents", kind: "number" }] };
    const ranks = rankPopupRowSets(
      [resolvePopupRows(DOGWOOD, { popup: unranked }), resolvePopupRows({}, { popup: HIGHEST })],
      { geojson },
    );
    assert.equal(walks.count, 0);
    assert.deepEqual(
      ranks.map((standing) => standing.size),
      [0, 0],
    );
    assert.deepEqual(rankPopupRowSets([], { geojson }), []);
  });

  it("agrees with a place worked out by comparing every pair of features", () => {
    // Made-up figures with many ties and some blanks, ranked in both orders at
    // once. The expected place is counted the slow way, one feature at a time.
    let seed = 7;
    const next = () => (seed = (seed * 48271) % 2147483647);
    const rows = Array.from({ length: 300 }, (_, index) => ({
      id: index,
      score: next() % 9 === 0 ? null : next() % 60,
      cost: (next() % 500) / 10,
    }));
    const popup: LayerPopupConfig = {
      fields: [
        { field: "score", kind: "number", rank: "highest" },
        { field: "cost", kind: "number", rank: "lowest" },
      ],
    };
    const ranks = rankPopupRowSets(
      rows.map((row) => resolvePopupRows(row, { popup })),
      { geojson: collection(rows) },
    );
    const scores = rows.flatMap((row) => (row.score === null ? [] : [row.score]));
    const costs = rows.map((row) => row.cost);
    assert.ok(scores.length < rows.length, "expected some features without a score");

    rows.forEach((row, index) => {
      const score = ranks[index].get("score");
      if (row.score === null) {
        assert.equal(score, undefined);
      } else {
        const own = row.score;
        assert.deepEqual(
          [score?.rank, score?.total, score?.tied],
          [
            scores.filter((value) => value > own).length + 1,
            scores.length,
            scores.filter((value) => value === own).length - 1,
          ],
        );
      }
      const cost = ranks[index].get("cost");
      assert.deepEqual(
        [cost?.rank, cost?.total, cost?.share],
        [
          costs.filter((value) => value < row.cost).length + 1,
          costs.length,
          costs.filter((value) => value <= row.cost).length / costs.length,
        ],
      );
    });
  });
});

describe("ranking a layer stored as columns", () => {
  const MIXED = [
    { name: "Alder", residents: 900, density: 12.5, census: "900" },
    { name: "Birch", residents: 4200, density: 48.25, census: "4200" },
    { name: "Cedar", residents: 150, density: null, census: "n/a" },
    { name: "Dogwood", residents: 2600, density: 30, census: "2600" },
    { name: "Elm", residents: 75, density: 3.75, census: "" },
  ];
  const popup: LayerPopupConfig = {
    fields: [
      { field: "residents", kind: "number", rank: "highest" },
      { field: "density", kind: "number", rank: "lowest" },
      { field: "census", kind: "number", rank: "highest" },
    ],
  };
  const clicked = MIXED[3];
  const expected = standings(clicked, { geojson: collection(MIXED) }, popup);

  it("has something to compare against", () => {
    assert.deepEqual(
      [...expected].map(([field, standing]) => [field, standing.rank, standing.total]),
      [
        ["residents", 2, 5],
        ["density", 3, 4],
        ["census", 2, 3],
      ],
    );
  });

  it("gives typed columns the same ranks as the GeoJSON they were packed from", () => {
    const batch = featureCollectionToGeoArrow(collection(MIXED), { columnar: true });
    assert.ok(batch?.columns, "expected a columnar batch");
    assert.deepEqual(standings(clicked, { geoarrow: batch }, popup), expected);
  });

  it("reads a batch kept outside the store by its handle", () => {
    const batch = featureCollectionToGeoArrow(collection(MIXED), { columnar: true });
    assert.ok(batch);
    const datasetId = registerVectorDataset(batch);
    assert.deepEqual(standings(clicked, { datasetId }, popup), expected);
  });

  it("reads a batch that keeps its attributes as row objects", () => {
    const batch = featureCollectionToGeoArrow(collection(MIXED));
    assert.ok(batch?.properties, "expected a row-object batch");
    assert.deepEqual(standings(clicked, { geoarrow: batch }, popup), expected);
  });

  it("gives no rank for a field the batch has no column for", () => {
    const batch = featureCollectionToGeoArrow(collection(MIXED), { columnar: true });
    assert.ok(batch);
    const ranks = standings(
      { ...clicked, elevation: 310 },
      { geoarrow: batch },
      { fields: [{ field: "elevation", kind: "number", rank: "highest" }] },
    );
    assert.equal(ranks.size, 0);
  });
});

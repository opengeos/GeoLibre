import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { featureFilter } from "@maplibre/maplibre-gl-style-spec";
import {
  compileQuickFilter,
  DEFAULT_LAYER_STYLE,
  type LayerQuickFilter,
  type LayerStyle,
} from "@geolibre/core";
import {
  profileQuickFilterFields,
  type QuickFilterFieldProfile,
} from "../apps/geolibre-desktop/src/lib/quick-filter-profile";
import { quickFilterTitle } from "../apps/geolibre-desktop/src/lib/quick-filter-title";
import {
  hasDatesAndValues,
  MAX_SMALL_MULTIPLE_VALUES,
  smallMultiplesOf,
  suggestedSmallMultiples,
  type SmallMultiple,
} from "../apps/geolibre-desktop/src/lib/small-multiples";

type Row = Record<string, unknown>;

function profileOf(values: unknown[]): QuickFilterFieldProfile {
  const rows: Row[] = values.map((value) => (value === undefined ? {} : { value }));
  const [profile] = profileQuickFilterFields(rows, { fields: ["value"] });
  assert.ok(profile);
  return profile;
}

const title = ({ filter }: { filter: LayerQuickFilter }, style?: LayerStyle) =>
  quickFilterTitle(filter, style, "(blank)", "en-US");

const titles = (values: unknown[]) => smallMultiplesOf(profileOf(values)).map((map) => title(map));

/** The values a map keeps, by MapLibre's own filter evaluation. */
function shown(multiple: SmallMultiple, values: unknown[]): unknown[] {
  const { filter } = featureFilter(
    compileQuickFilter(multiple.filter) as never,
    "layers[0].filter",
  );
  return values.filter((value) =>
    filter(
      { zoom: 0 },
      { type: 1, properties: value === undefined ? {} : { value } } as never,
      undefined as never,
    ),
  );
}

const ms = (iso: string) => Date.parse(iso);
const repeat = (value: unknown, times: number) => Array.from({ length: times }, () => value);

const FIELDS: Record<string, unknown[]> = {
  text: ["Park", "School", "Park", null, "", undefined],
  "mixed types": [1, "1", 2, true, "x"],
  "numeric text": ["10", "9", "10", " "],
  years: [2023, 2021, 2023, null],
  "ISO days": ["2023-12-31", "2024-01-01", "2024-12-31", null, undefined],
  "ISO times with an offset": ["2023-12-31T23:30:00-05:00", "2024-01-01T00:10:00Z"],
  "epoch milliseconds": [ms("2023-12-31T23:59:59Z"), ms("2024-01-01"), ms("2024-12-31T12:00Z")],
  "epoch seconds": [ms("2022-07-01") / 1000, ms("2024-02-29T23:59:59Z") / 1000],
  "months of one year": ["2024-02-01", "2024-02-29T08:00", "2024-11-30", "2024-12-31"],
  "epoch days of one month": [ms("2024-05-01"), ms("2024-05-31T23:00Z"), ms("2024-05-31")],
};

describe("smallMultiplesOf", () => {
  for (const [name, values] of Object.entries(FIELDS)) {
    it(`gives every feature one map, counted as its filter counts: ${name}`, () => {
      const multiples = smallMultiplesOf(profileOf(values));
      assert.ok(multiples.length > 1);
      for (const multiple of multiples) {
        assert.equal(shown(multiple, values).length, multiple.count, title(multiple));
      }
      const total = multiples.reduce((sum, { count }) => sum + count, 0);
      assert.equal(total, values.length);
    });
  }

  it("lists the maps in reading order, with features without a value last", () => {
    assert.deepEqual(titles(["Phase 10", "Phase 2", "Phase 2", "Phase 10", "Phase 10", null]), [
      "Phase 2",
      "Phase 10",
      "(blank)",
    ]);
    assert.deepEqual(titles([10, -5, 1.25, 1.5, -10]), ["-10", "-5", "1.25", "1.5", "10"]);
    assert.deepEqual(titles(["2024-03-01", "2019-06-01", "2021-01-01", ""]), [
      "2019",
      "2021",
      "2024",
      "(blank)",
    ]);
  });

  it("lists the exact values of an epoch field from the lowest", () => {
    const early = profileOf([-100000000, -200000000]);
    assert.deepEqual(
      smallMultiplesOf(early, true).map((map) => title(map)),
      ["-200000000", "-100000000"],
    );
  });

  it("knows the leap day of a year before 100", () => {
    const values = ["0000-02-28", "0000-02-29", "0000-03-01"];
    const [february] = smallMultiplesOf(profileOf(values));
    assert.equal(february.count, 2);
    assert.equal(shown(february, values).length, 2);
  });

  it("splits dates by month or day when a year or month holds them all", () => {
    assert.deepEqual(titles(["2024-11-03", "2024-02-10", "2024-02-20"]), ["Feb 2024", "Nov 2024"]);
    assert.deepEqual(titles(["2024-05-17T10:00:00Z", "2024-05-02"]), [
      "May 2, 2024",
      "May 17, 2024",
    ]);
    assert.deepEqual(titles(["2024-05-17", "2024-05-17"]), ["May 17, 2024"]);
  });

  it("counts text dates the way their filter compares them", () => {
    const values = ["2023-05-01", "2024-02-10", "2024-02-30", " 2024-06-01"];
    const years = smallMultiplesOf(profileOf(values));
    assert.deepEqual(
      years.map((map) => [title(map), map.count, shown(map, values).length]),
      [
        ["2023", 1, 1],
        ["2024", 2, 2],
      ],
    );
    const months = smallMultiplesOf(profileOf(["2024-02-10", "2024-02-30", "2024-03-01"]));
    assert.deepEqual(
      months.map((map) => [title(map), map.count, shown(map, values).length]),
      [
        ["Feb 2024", 1, 1],
        ["Mar 2024", 1, 0],
      ],
    );
  });

  it("splits a field that has dates and few values by either", () => {
    const codes = profileOf([20401010203, 4010, 20401010101, 20401010203].map((n) => n + 1e10));
    assert.equal(hasDatesAndValues(codes), true);
    const byValue = smallMultiplesOf(codes, true);
    assert.deepEqual(
      byValue.map((map) => [title(map), map.count]),
      [
        ["10000004010", 1],
        ["30401010101", 1],
        ["30401010203", 2],
      ],
    );
    const days = profileOf(["2024-05-17", "2023-01-05", "2024-05-17"]);
    assert.deepEqual(
      smallMultiplesOf(days, true).map((map) => title(map)),
      ["2023-01-05", "2024-05-17"],
    );
    const manyDays = profileOf(Array.from({ length: 300 }, (_, day) => day * 86400 + 1.7e9));
    assert.equal(hasDatesAndValues(manyDays), false);
    assert.equal(hasDatesAndValues(profileOf(["a", "b"])), false);
  });

  it("lists the values of numbers too long to be dates", () => {
    const codes = ["4204510000000011", "4204510000000012"];
    assert.equal(hasDatesAndValues(profileOf(codes)), false);
    assert.deepEqual(titles(codes), codes);
  });

  it("offers nothing for a field with too many values or none", () => {
    assert.deepEqual(titles(Array.from({ length: 201 }, (_, index) => `id-${index}`)), []);
    assert.deepEqual(titles([null, "", undefined]), []);
  });

  it("keeps a map that is showing a value the profile does not list", () => {
    const current: LayerQuickFilter[] = [
      { id: "a", field: "value", kind: "categorical", values: ["Park"] },
      { id: "b", field: "value", kind: "categorical", values: ["Quarry"] },
      { id: "c", field: "other", kind: "categorical", values: ["Elsewhere"] },
    ];
    const multiples = smallMultiplesOf(profileOf(["Park", "School"]), false, current);
    assert.deepEqual(
      multiples.map((map) => [title(map), map.count]),
      [
        ["Park", 1],
        ["School", 1],
        ["Quarry", 0],
      ],
    );
  });

  it("keeps the dates that are shown when no feature has one", () => {
    const [year] = smallMultiplesOf(profileOf(["2023-01-10", "2024-03-05"]));
    for (const values of [[undefined], [null, ""]]) {
      assert.deepEqual(
        smallMultiplesOf(profileOf(values), false, [year.filter]).map((map) => [
          title(map),
          map.count,
        ]),
        [["2023", 0]],
      );
    }
  });

  it("tells a year that is shown from its months, and dates from values", () => {
    const months = profileOf(["2024-01-10", "2024-03-05"]);
    const [year] = smallMultiplesOf(profileOf(["2024-01-10", "2023-03-05"])).slice(1);
    const shownNow: LayerQuickFilter[] = [
      year.filter,
      { id: "v", field: "value", kind: "categorical", values: ["2024-01-10"] },
    ];
    assert.deepEqual(
      smallMultiplesOf(months, false, shownNow).map((map) => title(map)),
      ["Jan 2024", "Mar 2024", "2024"],
    );
    assert.deepEqual(
      smallMultiplesOf(months, true, shownNow).map((map) => title(map)),
      ["2024-01-10", "2024-03-05"],
    );
  });
});

describe("suggestedSmallMultiples", () => {
  const suggestion = (values: unknown[]) => {
    const multiples = smallMultiplesOf(profileOf(values));
    const suggested = suggestedSmallMultiples(multiples);
    return multiples.filter(({ key }) => suggested.has(key)).map((map) => title(map));
  };

  it("starts with every map when they all fit, a year of months included", () => {
    const months = Array.from({ length: 12 }, (_, index) => ms(`2024-${index + 1}-15`));
    assert.equal(suggestion(months).length, 12);
    assert.deepEqual(suggestion(["b", "a", null]), ["a", "b", "(blank)"]);
  });

  it("starts with the latest years when there are too many", () => {
    const years = Array.from({ length: 20 }, (_, index) => 2005 + index);
    const latest = years.slice(-MAX_SMALL_MULTIPLE_VALUES).map(String);
    assert.deepEqual(suggestion([...years, ...repeat(2005, 9), null]), latest);
    assert.deepEqual(suggestion(years.map((year) => `${year}-06-01`)), latest);
  });

  it("starts with the most common values otherwise", () => {
    const letters = [..."abcdefghijklmnop"];
    const values = letters.flatMap((letter, index) => repeat(letter, index + 1));
    assert.deepEqual(
      suggestion([...values, ...repeat(null, 99)]),
      letters.slice(-MAX_SMALL_MULTIPLE_VALUES),
    );
  });
});

describe("quickFilterTitle", () => {
  const kind = (...values: (string | number)[]): { filter: LayerQuickFilter } => ({
    filter: { id: "a", field: "kind", kind: "categorical", values },
  });

  it("uses the legend's names when the layer is colored by the same field", () => {
    const style: LayerStyle = {
      ...DEFAULT_LAYER_STYLE,
      vectorStyleMode: "categorized",
      vectorStyleProperty: "kind",
      vectorStyleStops: [
        { value: "R1", color: "#ff0000", label: "Residential" },
        { value: "7", color: "#00ff00", label: " " },
      ],
    };
    assert.equal(title(kind("R1"), style), "Residential");
    assert.equal(title(kind(7), style), "7");
    assert.equal(title(kind("R1", "C2"), style), "Residential, C2");
    assert.equal(title(kind("R1"), { ...style, vectorStyleProperty: "zone" }), "R1");
    assert.equal(title(kind("R1"), { ...style, vectorStyleMode: "single" }), "R1");
  });

  it("names a hand-written filter without failing on it", () => {
    const date = (start: string, end: string) =>
      title({ filter: { id: "a", field: "built", kind: "date", start, end } });
    assert.equal(date("2023-04-01", "2024-03-31"), "2023-04-01 – 2024-03-31");
    assert.equal(date("soon", "soon"), "soon – soon");
    assert.equal(title({ filter: { id: "a", field: "area", kind: "range", min: 5 } }), "area");
  });
});

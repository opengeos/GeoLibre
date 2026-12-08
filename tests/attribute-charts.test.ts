import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  categoricalColumns,
  categoryColumnOptions,
  coerceNumericStringRows,
  computeBar,
  computeBox,
  computeHistogram,
  computeIndicator,
  computeLine,
  computePie,
  computeScatter,
  distinctCategoryValues,
  formatAxisValue,
  numericColumns,
  numericValues,
  pickAnalysisRows,
  toFiniteNumber,
  type ChartRow,
} from "../apps/geolibre-desktop/src/lib/attribute-charts";

function rows(...properties: Record<string, unknown>[]): ChartRow[] {
  return properties.map((p) => ({ properties: p }));
}

describe("toFiniteNumber", () => {
  it("accepts finite numbers and numeric strings, rejects the rest", () => {
    assert.equal(toFiniteNumber(42), 42);
    assert.equal(toFiniteNumber("3.5"), 3.5);
    assert.equal(toFiniteNumber("  -7 "), -7);
    assert.equal(toFiniteNumber(""), null);
    assert.equal(toFiniteNumber("abc"), null);
    assert.equal(toFiniteNumber(true), null);
    assert.equal(toFiniteNumber(null), null);
    assert.equal(toFiniteNumber(Number.NaN), null);
    assert.equal(toFiniteNumber(Infinity), null);
  });
});

describe("pickAnalysisRows", () => {
  const source = [
    { featureId: "1", properties: { population: "42", note: "a" } },
    { featureId: "2", properties: { population: "84", note: "b" } },
    { featureId: "3", properties: { population: "n/a", note: "c" } },
    { featureId: "4", properties: { population: "n/a", note: "d" } },
  ];

  it("keeps the requested features in layer order", () => {
    const picked = pickAnalysisRows(source, source, new Set(["3", "1"]));
    assert.deepEqual(
      picked.map((row) => row.properties.note),
      ["a", "c"],
    );
  });

  it("keeps the whole layer's numeric inference for a subset that would not earn it", () => {
    const analysis = coerceNumericStringRows(source);
    // Half the layer is numeric, so `population` is adapted for every scope.
    assert.equal(analysis[0].properties.population, 42);
    // On its own this pair is a single numeric value out of two populated rows,
    // under the threshold — re-coercing it would hand the statistics a string.
    const picked = pickAnalysisRows(analysis, source, new Set(["2", "3"]));
    assert.deepEqual(
      picked.map((row) => row.properties.population),
      [84, "n/a"],
    );
    assert.equal(coerceNumericStringRows(picked)[0].properties.population, 84);
  });

  it("returns nothing for an empty selection", () => {
    assert.deepEqual(pickAnalysisRows(source, source, new Set()), []);
  });
});

describe("coerceNumericStringRows", () => {
  it("adapts numeric strings without mutating text or source rows", () => {
    const data = rows(
      { population: "42", label: "A01", blank: "" },
      { population: "84", label: "A02", blank: "" },
    );
    const adapted = coerceNumericStringRows(data);
    assert.deepEqual(adapted[0].properties, { population: 42, label: "A01", blank: "" });
    assert.equal(data[0].properties.population, "42");
  });

  it("leaves a mostly-text column verbatim, stray numeric cells included", () => {
    const data = rows(
      { notes: "3" },
      { notes: "3.0" },
      { notes: "yes" },
      { notes: "n/a" },
      { notes: "pending" },
    );
    const adapted = coerceNumericStringRows(data);
    assert.equal(adapted[0].properties.notes, "3");
    assert.equal(adapted[1].properties.notes, "3.0");
    assert.equal(distinctCategoryValues(adapted, "notes").length, 5);
  });

  it("preserves common identifiers and columns containing leading zeroes", () => {
    const data = rows(
      { FIPS: "37009", population: "42", district: "037009" },
      { FIPS: "37005", population: "84", district: "37005" },
    );
    const adapted = coerceNumericStringRows(data);
    assert.deepEqual(adapted[0].properties, {
      FIPS: "37009",
      population: 42,
      district: "037009",
    });
    assert.equal(adapted[1].properties.FIPS, "37005");
    assert.equal(adapted[1].properties.district, "37005");
  });

  it("preserves compact GIS identifier fields without leading zeroes", () => {
    const data = rows(
      {
        GEOID: "6",
        GEOID10: "60",
        FID: "1",
        OBJECTID: "10",
        STATEFP: "36",
        TRACTCE: "100",
        BLOCKCE: "200",
        population: "42",
      },
      {
        GEOID: "12",
        GEOID10: "120",
        FID: "2",
        OBJECTID: "20",
        STATEFP: "48",
        TRACTCE: "300",
        BLOCKCE: "400",
        population: "84",
      },
    );

    const adapted = coerceNumericStringRows(data);
    assert.deepEqual(
      adapted.map(({ properties }) => properties),
      [
        {
          GEOID: "6",
          GEOID10: "60",
          FID: "1",
          OBJECTID: "10",
          STATEFP: "36",
          TRACTCE: "100",
          BLOCKCE: "200",
          population: 42,
        },
        {
          GEOID: "12",
          GEOID10: "120",
          FID: "2",
          OBJECTID: "20",
          STATEFP: "48",
          TRACTCE: "300",
          BLOCKCE: "400",
          population: 84,
        },
      ],
    );
  });

  it("reuses rows that have no values to coerce", () => {
    const data = rows({ name: "Alpha", code: "37009" });
    assert.equal(coerceNumericStringRows(data)[0], data[0]);
  });
});

describe("numericColumns", () => {
  it("keeps columns that are mostly numeric, drops text/id-like ones", () => {
    const data = rows(
      { pop: 10, name: "A", code: "x1" },
      { pop: 20, name: "B", code: "x2" },
      { pop: 30, name: "C", code: 99 },
    );
    assert.deepEqual(numericColumns(data, ["pop", "name", "code"]), ["pop"]);
  });

  it("requires at least two numeric values", () => {
    const data = rows({ a: 1 }, { a: null }, { a: "" });
    assert.deepEqual(numericColumns(data, ["a"]), []);
  });

  it("keeps numeric strings out of numeric columns by default", () => {
    const data = rows({ a: "1" }, { a: "2" }, { a: "3" });
    assert.deepEqual(numericColumns(data, ["a"]), []);
  });

  it("infers numeric strings after adapting a string-only source", () => {
    const data = rows({ a: "1" }, { a: "2" }, { a: "3" });
    assert.deepEqual(numericColumns(coerceNumericStringRows(data), ["a"]), ["a"]);
  });
});

describe("numericValues", () => {
  it("collects only the finite numeric values", () => {
    const data = rows({ a: 1 }, { a: "2" }, { a: "x" }, { a: null });
    assert.deepEqual(numericValues(data, "a"), [1]);
  });
});

describe("computeHistogram", () => {
  it("returns null for no values", () => {
    assert.equal(computeHistogram([], 10), null);
  });

  it("bins values into equal-width buckets with the max in the last bin", () => {
    const result = computeHistogram([0, 1, 2, 3, 4], 2);
    assert.ok(result);
    assert.equal(result.min, 0);
    assert.equal(result.max, 4);
    assert.equal(result.total, 5);
    assert.equal(result.bins.length, 2);
    // bin 0: [0,2) -> 0,1 ; bin 1: [2,4] -> 2,3,4
    assert.equal(result.bins[0].count, 2);
    assert.equal(result.bins[1].count, 3);
    assert.equal(result.maxCount, 3);
  });

  it("collapses to a single bin when all values are equal", () => {
    const result = computeHistogram([5, 5, 5], 8);
    assert.ok(result);
    assert.equal(result.bins.length, 1);
    assert.equal(result.bins[0].count, 3);
    assert.equal(result.min, 5);
    assert.equal(result.max, 5);
  });

  it("clamps the bin count into range", () => {
    assert.equal(computeHistogram([1, 2, 3], 0)?.bins.length, 1);
    assert.equal(computeHistogram([1, 2, 3], 999)?.bins.length, 50);
  });

  describe("clipOutliers (#3455)", () => {
    const typical = Array.from({ length: 1282 }, (_, i) => Math.round((i / 1281) * 4800));
    const withOutliers = [...typical, 1e12, -42.5];
    const binned = (result: ReturnType<typeof computeHistogram>) =>
      (result?.bins ?? []).reduce((sum, bin) => sum + bin.count, 0) +
      (result?.underflow?.count ?? 0) +
      (result?.overflow?.count ?? 0);

    it("spans the bins over the typical range with an overflow bin at each end", () => {
      const result = computeHistogram(withOutliers, 20, { clipOutliers: true });
      assert.ok(result?.underflow && result.overflow);
      assert.equal(result.bins.length, 20);
      assert.ok(result.min >= 0 && result.max <= 4800);
      assert.equal(result.bins[0].x0, result.min);
      assert.equal(result.bins[19].x1, result.max);
      assert.equal(result.underflow.x0, -42.5);
      assert.equal(result.underflow.x1, result.min);
      assert.equal(result.overflow.x0, result.max);
      assert.equal(result.overflow.x1, 1e12);
      // No regular bar holds (nearly) every value any more.
      assert.ok(result.bins.every((bin) => bin.count < 200));
    });

    it("keeps every value: the bins and overflow bins sum to the total", () => {
      const result = computeHistogram(withOutliers, 20, { clipOutliers: true });
      assert.equal(result?.total, 1284);
      assert.equal(binned(result), 1284);
      for (const bins of [1, 7, 50]) {
        const other = computeHistogram(withOutliers, bins, { clipOutliers: true });
        assert.equal(binned(other), 1284);
      }
    });

    it("counts the outliers beyond the typical range in the overflow bin", () => {
      // Five values at 1e12 are under 1% of 1,287, so the 99th percentile stays
      // a typical value and the bins clip to the typical range.
      const sparse = [...typical, ...Array(5).fill(1e12)];
      const result = computeHistogram(sparse, 20, { clipOutliers: true });
      // The 8 typical values above the 99th percentile, plus the 5 outliers.
      assert.equal(result?.overflow?.count, 13);
      const tallest = Math.max(
        ...(result?.bins ?? []).map((bin) => bin.count),
        result?.underflow?.count ?? 0,
        result?.overflow?.count ?? 0,
      );
      assert.equal(result?.maxCount, tallest);
    });

    it("leaves values without outliers binned over their exact extent", () => {
      const plain = computeHistogram(typical, 20);
      const clipped = computeHistogram(typical, 20, { clipOutliers: true });
      assert.deepEqual(clipped, plain);
      assert.equal(clipped?.underflow, undefined);
      assert.equal(clipped?.overflow, undefined);
    });

    it("does nothing unless asked", () => {
      const result = computeHistogram(withOutliers, 20);
      assert.equal(result?.min, -42.5);
      assert.equal(result?.max, 1e12);
      assert.equal(result?.bins[0].count, 1283);
      assert.equal(result?.underflow, undefined);
    });
  });
});

describe("computeScatter", () => {
  it("returns only rows where both fields are finite, with extents", () => {
    const data = rows({ x: 1, y: 10 }, { x: 2, y: 20 }, { x: "bad", y: 30 }, { x: 4, y: null });
    const result = computeScatter(data, "x", "y");
    assert.ok(result);
    assert.deepEqual(result.points, [
      { x: 1, y: 10 },
      { x: 2, y: 20 },
    ]);
    assert.equal(result.total, 2);
    assert.equal(result.xMin, 1);
    assert.equal(result.xMax, 2);
    assert.equal(result.yMin, 10);
    assert.equal(result.yMax, 20);
  });

  it("caps rendered points but keeps full count and extents", () => {
    const data = rows({ x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }, { x: 9, y: 9 });
    const result = computeScatter(data, "x", "y", 2);
    assert.ok(result);
    assert.equal(result.points.length, 2); // capped sample
    assert.equal(result.total, 4); // full count
    assert.equal(result.xMax, 9); // extents span all points, not just the sample
    assert.equal(result.yMax, 9);
  });

  it("samples evenly across the dataset, not just the leading rows", () => {
    const data = Array.from({ length: 10 }, (_, i) => ({
      properties: { x: i, y: i },
    }));
    const result = computeScatter(data, "x", "y", 5);
    assert.ok(result);
    // stride = ceil(10/5) = 2 → indices 0,2,4,6,8 span the whole range.
    assert.deepEqual(
      result.points.map((p) => p.x),
      [0, 2, 4, 6, 8],
    );
  });

  it("returns null when no row has both values", () => {
    const data = rows({ x: 1, y: null }, { x: null, y: 2 });
    assert.equal(computeScatter(data, "x", "y"), null);
  });
});

describe("categoricalColumns", () => {
  it("keeps low-cardinality fields and drops high-cardinality ones", () => {
    const data = rows(
      { kind: "a", id: "u1" },
      { kind: "b", id: "u2" },
      { kind: "a", id: "u3" },
      { kind: "a", id: "u4" },
    );
    // kind has 2 distinct values; id has 4 (one per row) → excluded at cap 3.
    assert.deepEqual(categoricalColumns(data, ["kind", "id"], 3), ["kind"]);
  });

  it("treats low-cardinality numeric codes as categorical", () => {
    const data = rows({ year: 2020 }, { year: 2021 }, { year: 2020 });
    assert.deepEqual(categoricalColumns(data, ["year"]), ["year"]);
  });

  it("rejects fully-unique fields even in a small sample", () => {
    const data = rows({ code: "a" }, { code: "b" }, { code: "c" });
    assert.deepEqual(categoricalColumns(data, ["code"]), []);
  });

  it("rejects mostly-unique id-like columns relative to row count", () => {
    // 20 rows: `name` is unique per row (id-like) and excluded; `kind` repeats.
    const data = Array.from({ length: 20 }, (_, i) => ({
      properties: { name: `n${i}`, kind: i % 2 === 0 ? "x" : "y" },
    }));
    assert.deepEqual(categoricalColumns(data, ["name", "kind"]), ["kind"]);
  });
});

describe("categoryColumnOptions", () => {
  it("keeps unique label fields selectable after preferred categories", () => {
    const data = rows(
      { name: "Alpha", region: "North", population: 10 },
      { name: "Beta", region: "North", population: 20 },
      { name: "Gamma", region: "South", population: 30 },
    );

    assert.deepEqual(categoryColumnOptions(data, ["name", "region", "population"]), [
      "region",
      "name",
      "population",
    ]);
  });

  it("preserves field order when no preferred category is detected", () => {
    const data = rows(
      { name: "Alpha", region: "North" },
      { name: "Beta", region: "South" },
      { name: "Gamma", region: "East" },
    );

    assert.deepEqual(categoryColumnOptions(data, ["name", "region"]), ["name", "region"]);
  });
});

describe("computeBar", () => {
  const data = rows(
    { kind: "a", pop: 10 },
    { kind: "b", pop: 20 },
    { kind: "a", pop: 30 },
    { kind: "a", pop: null },
  );

  it("counts rows per category, sorted by value descending", () => {
    const result = computeBar(data, "kind", "count", null);
    assert.ok(result);
    assert.deepEqual(
      result.bars.map((b) => [b.label, b.value]),
      [
        ["a", 3],
        ["b", 1],
      ],
    );
    assert.equal(result.maxValue, 3);
  });

  it("sums and averages a value field over finite values only", () => {
    const sum = computeBar(data, "kind", "sum", "pop");
    assert.equal(sum?.bars.find((b) => b.label === "a")?.value, 40);
    const mean = computeBar(data, "kind", "mean", "pop");
    // category "a": values 10 and 30 (null skipped) → mean 20
    assert.equal(mean?.bars.find((b) => b.label === "a")?.value, 20);
  });

  it("reports a negative minValue and zero maxValue for all-negative sums", () => {
    const data = rows({ k: "a", v: -5 }, { k: "a", v: -3 }, { k: "b", v: -1 });
    const result = computeBar(data, "k", "sum", "v");
    assert.equal(result?.maxValue, 0);
    assert.equal(result?.minValue, -8);
  });

  it("omits sum/mean categories that have no numeric samples", () => {
    const data = rows({ kind: "a", v: 5 }, { kind: "b", v: null }, { kind: "b", v: "x" });
    // "b" has no finite value → excluded from sum (not shown as a zero bar).
    const result = computeBar(data, "kind", "sum", "v");
    assert.deepEqual(
      result?.bars.map((b) => b.label),
      ["a"],
    );
  });

  it("buckets null/blank categories as (blank) and caps to top-N", () => {
    const blanks = rows({ k: null }, { k: "" }, { k: "x" });
    const result = computeBar(blanks, "k", "count", null);
    assert.equal(result?.bars.find((b) => b.label === "(blank)")?.value, 2);

    const many = rows({ k: "a" }, { k: "b" }, { k: "c" }, { k: "a" });
    const capped = computeBar(many, "k", "count", null, 2);
    assert.equal(capped?.bars.length, 2);
    assert.equal(capped?.truncated, 1);
  });
});

describe("computeLine", () => {
  it("keeps original row index as x and skips non-numeric rows", () => {
    const data = rows({ v: 5 }, { v: "x" }, { v: 9 });
    const result = computeLine(data, "v");
    assert.ok(result);
    assert.deepEqual(result.points, [
      { index: 0, value: 5 },
      { index: 2, value: 9 },
    ]);
    assert.equal(result.min, 5);
    assert.equal(result.max, 9);
    assert.equal(result.length, 3);
  });

  it("returns null when no value is numeric", () => {
    assert.equal(computeLine(rows({ v: "a" }), "v"), null);
  });
});

describe("computeBox", () => {
  it("computes the five-number summary with interpolation", () => {
    const result = computeBox([1, 2, 3, 4, 5]);
    assert.deepEqual(result, {
      min: 1,
      q1: 2,
      median: 3,
      q3: 4,
      max: 5,
      count: 5,
    });
  });

  it("handles a single value and empty input", () => {
    assert.deepEqual(computeBox([7]), {
      min: 7,
      q1: 7,
      median: 7,
      q3: 7,
      max: 7,
      count: 1,
    });
    assert.equal(computeBox([]), null);
  });
});

describe("formatAxisValue", () => {
  it("formats integers, decimals, and extreme magnitudes compactly", () => {
    assert.equal(formatAxisValue(42), "42");
    assert.equal(formatAxisValue(3.14159), "3.142");
    assert.equal(formatAxisValue(0.5), "0.5");
    assert.equal(formatAxisValue(1234567), "1234567");
    assert.equal(formatAxisValue(0.0001), "1.0e-4");
    // negatives mirror their positive counterparts
    assert.equal(formatAxisValue(-42), "-42");
    assert.equal(formatAxisValue(-0.0001), "-1.0e-4");
    // very large integers switch to exponential so labels stay short
    assert.equal(formatAxisValue(9007199254740991), "9.0e+15");
  });
});

describe("computePie", () => {
  it("counts rows per category and totals the whole", () => {
    const data = rows({ kind: "a" }, { kind: "a" }, { kind: "b" }, { kind: null });
    const result = computePie(data, "kind", "count", null);
    assert.ok(result);
    assert.equal(result.total, 4);
    assert.equal(result.slices.length, 3); // a, b, (blank)
    assert.equal(result.slices[0].label, "a");
    assert.equal(result.slices[0].value, 2);
  });

  it("sums a value field and keeps only positive contributions", () => {
    const data = rows({ kind: "a", amt: 10 }, { kind: "b", amt: -5 }, { kind: "c", amt: 0 });
    const result = computePie(data, "kind", "sum", "amt");
    assert.ok(result);
    // Only "a" has a positive sum; non-positive slices are dropped.
    assert.equal(result.slices.length, 1);
    assert.equal(result.total, 10);
  });

  it("folds categories beyond the cap into an (other) slice", () => {
    const data = rows(...Array.from({ length: 12 }, (_, i) => ({ kind: `k${i}` })));
    const result = computePie(data, "kind", "count", null, 4);
    assert.ok(result);
    assert.equal(result.slices.length, 4);
    assert.equal(result.slices[3].label, "(other)");
    // 12 unique singletons; the top 3 are shown, the other 9 fold together.
    assert.equal(result.otherCount, 9);
    assert.equal(result.total, 12);
  });

  it("returns null when there is nothing positive to chart", () => {
    assert.equal(computePie(rows(), "kind", "count", null), null);
    assert.equal(computePie(rows({ kind: "a", amt: -1 }), "kind", "sum", "amt"), null);
  });

  it("renames the overflow slice when a real (other) category exists", () => {
    const data = rows(
      { kind: "(other)" },
      { kind: "(other)" },
      { kind: "a" },
      { kind: "b" },
      { kind: "c" },
    );
    // Cap at 2 slices: one real category plus the folded remainder. The real
    // "(other)" category is the largest, so the fold must use a distinct label.
    const result = computePie(data, "kind", "count", null, 2);
    assert.ok(result);
    const labels = result.slices.map((s) => s.label);
    assert.equal(new Set(labels).size, labels.length); // no duplicate labels
    assert.ok(labels.includes("(other categories)"));
  });
});

describe("computeIndicator", () => {
  it("takes the min and max of a layer too large to spread into arguments", () => {
    const large = Array.from({ length: 200_000 }, (_, i) => ({ properties: { v: i - 5 } }));
    assert.equal(computeIndicator(large, "v", "min"), -5);
    assert.equal(computeIndicator(large, "v", "max"), 199_994);
  });
});

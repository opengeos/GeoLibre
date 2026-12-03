import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { Window as HappyWindow } from "happy-dom";
import { DEFAULT_LAYER_STYLE, useAppStore, type GeoLibreLayer } from "@geolibre/core";
import type { TimeSliderControl } from "maplibre-gl-time-slider";
import { createPluginTranslator } from "../packages/plugins/src/plugin-i18n";
import type { TimeBinding } from "../packages/plugins/src/time-slider-binding";
import {
  HISTOGRAM_DEFAULT_BINS,
  HISTOGRAM_MAX_BINS,
  HISTOGRAM_MIN_BINS,
  buildTimeRangeFilter,
  chooseHistogramBinCount,
  clampTimeWindow,
  collectTemporalHistogram,
  countFeaturesInWindow,
  createDefaultTimeWindow,
  createWindowFromDrag,
  extractBoundTimestamps,
  formatWindowDateLabel,
  fractionToEpochMs,
  hasHistogramData,
  isBinInWindow,
  isTimeSpanVisibleAtInstant,
  isTimeSpanVisibleInWindow,
  resizeTimeWindow,
  translateTimeWindow,
  windowToFractions,
  type TimeWindowRange,
} from "../packages/plugins/src/plugins/time-slider-histogram";
import {
  createTimeSliderHistogramOverlay,
  findTimeSliderDockElement,
} from "../packages/plugins/src/plugins/time-slider-histogram-overlay";
import {
  __getActiveTimeWindowForTests,
  __reconcileBoundLayersForTests,
  __resetBoundFilterScheduleForTests,
  __setActiveTimeWindowForTests,
} from "../packages/plugins/src/plugins/maplibre-time-slider";

const DAY_MS = 86_400_000;
const YEAR_2020 = Date.UTC(2020, 0, 1);
const YEAR_2024 = Date.UTC(2024, 0, 1);

describe("chooseHistogramBinCount", () => {
  it("scales with rendered track width and clamps to [32, 64]", () => {
    assert.equal(chooseHistogramBinCount(YEAR_2024 - YEAR_2020, 120), HISTOGRAM_MIN_BINS);
    assert.equal(chooseHistogramBinCount(YEAR_2024 - YEAR_2020, 400), 50);
    assert.equal(chooseHistogramBinCount(YEAR_2024 - YEAR_2020, 1200), HISTOGRAM_MAX_BINS);
  });

  it("picks clean span-based counts within [32, 64] when track width is absent", () => {
    const shortSpan = chooseHistogramBinCount(12 * 3_600_000);
    const mediumSpan = chooseHistogramBinCount(30 * DAY_MS);
    const longSpan = chooseHistogramBinCount(5 * 365 * DAY_MS);
    for (const count of [shortSpan, mediumSpan, longSpan]) {
      assert.ok(count >= HISTOGRAM_MIN_BINS && count <= HISTOGRAM_MAX_BINS);
    }
    assert.equal(chooseHistogramBinCount(Number.NaN), HISTOGRAM_DEFAULT_BINS);
  });
});

describe("extractBoundTimestamps", () => {
  it("parses valid values and skips empty or invalid entries", () => {
    const timestamps = extractBoundTimestamps(
      [
        { ts: "2020-01-01" },
        { ts: null },
        { ts: "" },
        { ts: "not-a-date" },
        { ts: 2021 },
        { ts: 1_600_000_000 },
        { ts: Number.NaN },
        undefined,
      ],
      "ts",
    );
    assert.deepEqual(timestamps, [Date.UTC(2020, 0, 1), Date.UTC(2021, 0, 1), 1_600_000_000_000]);
  });
});

describe("collectTemporalHistogram", () => {
  it("returns an empty histogram for non-finite bounds or no timestamps", () => {
    const invalid = collectTemporalHistogram({
      minMs: Number.NaN,
      maxMs: YEAR_2024,
      timestamps: [YEAR_2020],
    });
    assert.equal(invalid.bins.length, 0);
    assert.equal(hasHistogramData(invalid), false);

    const empty = collectTemporalHistogram({
      minMs: YEAR_2020,
      maxMs: YEAR_2024,
      binCount: 40,
    });
    assert.equal(empty.bins.length, 40);
    assert.equal(empty.totalCount, 0);
    assert.equal(empty.maxCount, 0);
    assert.equal(hasHistogramData(empty), false);
  });

  it("handles a single-instant span without NaN or division by zero", () => {
    const single = collectTemporalHistogram({
      minMs: YEAR_2020,
      maxMs: YEAR_2020,
      timestamps: [YEAR_2020, YEAR_2020],
    });
    assert.equal(single.bins.length, 1);
    assert.equal(single.bins[0].startFraction, 0);
    assert.equal(single.bins[0].endFraction, 1);
    assert.equal(single.bins[0].count, 2);
    assert.equal(single.maxCount, 2);
    assert.equal(single.totalCount, 2);
    assert.equal(hasHistogramData(single), true);
  });

  it("places boundary maxMs timestamps in the last bin and skips out-of-range or non-finite values", () => {
    const histogram = collectTemporalHistogram({
      minMs: 0,
      maxMs: 1000,
      binCount: 10,
      timestamps: [
        -50,
        0,
        50,
        999,
        1000,
        1050,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
      ],
    });
    assert.equal(histogram.totalCount, 4);
    assert.equal(histogram.bins[0].count, 2);
    assert.equal(histogram.bins[9].count, 2);
    assert.equal(histogram.maxCount, 2);
  });

  it("normalizes reversed bounds", () => {
    const histogram = collectTemporalHistogram({
      minMs: 1000,
      maxMs: 0,
      binCount: 4,
      timestamps: [100, 900],
    });
    assert.equal(histogram.minMs, 0);
    assert.equal(histogram.maxMs, 1000);
    assert.equal(histogram.bins[0].count, 1);
    assert.equal(histogram.bins[3].count, 1);
  });

  it("aggregates multiple bound vector layers and KML TimeSpan/TimeStamp frames together", () => {
    const isoBinding: TimeBinding = {
      property: "observed_at",
      valueKind: "isoDate",
      min: Date.UTC(2020, 0, 1),
      max: Date.UTC(2020, 0, 11),
      granularity: "day",
      window: { unit: "day", before: 0, after: 1 },
    };
    const epochBinding: TimeBinding = {
      property: "epoch_s",
      valueKind: "epochS",
      min: Date.UTC(2020, 0, 1),
      max: Date.UTC(2020, 0, 11),
      granularity: "day",
      window: { unit: "day", before: 0, after: 1 },
    };
    const minMs = Date.UTC(2020, 0, 1);
    const maxMs = Date.UTC(2020, 0, 11);

    const histogram = collectTemporalHistogram({
      minMs,
      maxMs,
      binCount: 10, // 1 day per bin
      boundLayers: [
        {
          binding: isoBinding,
          records: [
            { observed_at: "2020-01-01" },
            { observed_at: "2020-01-01" },
            { observed_at: "2020-01-05" },
          ],
        },
        {
          binding: epochBinding,
          records: [{ epoch_s: Date.UTC(2020, 0, 5) / 1000 }],
        },
      ],
      timeSpans: [
        // KML TimeSpan covering days 2..4 (bins 1, 2) with weight 3
        { begin: Date.UTC(2020, 0, 2), end: Date.UTC(2020, 0, 4), weight: 3 },
        // KML TimeStamp (end === null) on day 8 (bin 7) with default weight 1
        { begin: Date.UTC(2020, 0, 8), end: null },
      ],
    });

    assert.equal(histogram.bins[0].count, 2); // Jan 1
    assert.equal(histogram.bins[1].count, 3); // Jan 2 (KML span)
    assert.equal(histogram.bins[2].count, 3); // Jan 3 (KML span)
    assert.equal(histogram.bins[3].count, 0); // Jan 4 (half-open end excluded)
    assert.equal(histogram.bins[4].count, 2); // Jan 5 (iso + epoch layers)
    assert.equal(histogram.bins[7].count, 1); // Jan 8 (KML timestamp)
    assert.equal(histogram.maxCount, 3);
    // 3 iso + 1 epoch + 3 KML span weight + 1 KML timestamp = 8
    assert.equal(histogram.totalCount, 8);
  });

  it("counts exact timestamps and deduplicates multi-bin KML spans in countFeaturesInWindow", () => {
    const histogram = collectTemporalHistogram({
      minMs: 0,
      maxMs: 400,
      binCount: 4, // [0,100), [100,200), [200,300), [300,400]
      timestamps: [10, 90, 110, 120, 250, 390],
    });
    // Sub-bin window [0, 50] counts only timestamp 10, not 90 in the same bin
    assert.equal(countFeaturesInWindow(histogram, { startMs: 0, endMs: 50 }), 1);
    assert.equal(countFeaturesInWindow(histogram, { startMs: 60, endMs: 95 }), 1);
    assert.equal(countFeaturesInWindow(histogram, { startMs: 0, endMs: 100 }), 2);
    assert.equal(countFeaturesInWindow(histogram, { startMs: 100, endMs: 200 }), 2);
    assert.equal(countFeaturesInWindow(histogram, { startMs: 0, endMs: 400 }), 6);
    assert.equal(
      isBinInWindow(histogram.bins[0], { startMs: 100, endMs: 200 }, histogram.bins.length),
      false,
    );

    // KML frame with weight 3 spanning 4 bins must count once (3), not 12
    const kmlHistogram = collectTemporalHistogram({
      minMs: 0,
      maxMs: 400,
      binCount: 4,
      timeSpans: [{ begin: 0, end: 400, weight: 3 }],
    });
    assert.deepEqual(
      kmlHistogram.bins.map((b) => b.count),
      [3, 3, 3, 3],
    );
    assert.equal(kmlHistogram.totalCount, 3);
    assert.equal(countFeaturesInWindow(kmlHistogram, { startMs: 0, endMs: 400 }), 3);
    assert.equal(countFeaturesInWindow(kmlHistogram, { startMs: 100, endMs: 250 }), 3);

    // Open-ended frame beginning before histogram bounds is still retained for exact counts
    const preRangeOpenEnded = collectTemporalHistogram({
      minMs: 100,
      maxMs: 400,
      binCount: 3,
      timeSpans: [{ begin: 0, end: null, weight: 3 }],
    });
    assert.equal(countFeaturesInWindow(preRangeOpenEnded, { startMs: 200, endMs: 300 }), 3);

    // Bounded frame starting at the inclusive upper endpoint is retained for exact counts
    const upperEdgeFrame = collectTemporalHistogram({
      minMs: 0,
      maxMs: 400,
      binCount: 4,
      timeSpans: [{ begin: 400, end: 500, weight: 2 }],
    });
    assert.equal(countFeaturesInWindow(upperEdgeFrame, { startMs: 300, endMs: 400 }), 2);
    assert.equal(countFeaturesInWindow(upperEdgeFrame, { startMs: 300, endMs: 399 }), 0);
  });
});

describe("time window geometry (clamp, translate, resize, drag)", () => {
  it("clamps, orders, and enforces minimum width including near the upper bound", () => {
    assert.equal(clampTimeWindow({ startMs: 0, endMs: 10 }, Number.NaN, 100), null);
    assert.deepEqual(clampTimeWindow({ startMs: 80, endMs: 20 }, 0, 100, 10), {
      startMs: 20,
      endMs: 80,
    });
    // Too narrow near the right edge pushes startMs left to satisfy minWidth
    assert.deepEqual(clampTimeWindow({ startMs: 98, endMs: 100 }, 0, 100, 10), {
      startMs: 90,
      endMs: 100,
    });
  });

  it("creates a default window anchored at current date and clamped inside bounds", () => {
    assert.deepEqual(createDefaultTimeWindow(0, 1000, 200, 0.25), {
      startMs: 200,
      endMs: 450,
    });
    assert.deepEqual(createDefaultTimeWindow(0, 1000, 900, 0.25), {
      startMs: 750,
      endMs: 1000,
    });
  });

  it("translates a window while strictly preserving its duration at both edges", () => {
    const win: TimeWindowRange = { startMs: 200, endMs: 400 };
    assert.deepEqual(translateTimeWindow(win, 150, 0, 1000), { startMs: 350, endMs: 550 });
    assert.deepEqual(translateTimeWindow(win, -500, 0, 1000), { startMs: 0, endMs: 200 });
    assert.deepEqual(translateTimeWindow(win, 900, 0, 1000), { startMs: 800, endMs: 1000 });
    // Full-span window stays full-span
    assert.deepEqual(translateTimeWindow({ startMs: 0, endMs: 1000 }, 50, 0, 1000), {
      startMs: 0,
      endMs: 1000,
    });
  });

  it("resizes start and end handles without crossing or collapsing below minWidth", () => {
    const win: TimeWindowRange = { startMs: 200, endMs: 600 };
    assert.deepEqual(resizeTimeWindow(win, "start", 100, 0, 1000, 50), {
      startMs: 100,
      endMs: 600,
    });
    assert.deepEqual(resizeTimeWindow(win, "start", 700, 0, 1000, 50), {
      startMs: 550,
      endMs: 600,
    });
    assert.deepEqual(resizeTimeWindow(win, "end", 900, 0, 1000, 50), {
      startMs: 200,
      endMs: 900,
    });
    assert.deepEqual(resizeTimeWindow(win, "end", 100, 0, 1000, 50), {
      startMs: 200,
      endMs: 250,
    });
    assert.deepEqual(resizeTimeWindow(win, "start", -50, 0, 1000, 50), {
      startMs: 0,
      endMs: 600,
    });
    assert.deepEqual(resizeTimeWindow(win, "end", 1200, 0, 1000, 50), {
      startMs: 200,
      endMs: 1000,
    });
  });

  it("creates a brushed window from left-to-right or right-to-left drags", () => {
    assert.deepEqual(createWindowFromDrag(300, 700, 0, 1000, 20), { startMs: 300, endMs: 700 });
    assert.deepEqual(createWindowFromDrag(700, 300, 0, 1000, 20), { startMs: 300, endMs: 700 });
    assert.deepEqual(createWindowFromDrag(995, 995, 0, 1000, 20), { startMs: 980, endMs: 1000 });
  });

  it("round-trips fractions and epoch ms cleanly", () => {
    assert.deepEqual(windowToFractions({ startMs: 250, endMs: 750 }, 0, 1000), {
      startFraction: 0.25,
      endFraction: 0.75,
    });
    assert.equal(fractionToEpochMs(0.5, 100, 300), 200);
    assert.equal(fractionToEpochMs(-1, 100, 300), 100);
    assert.equal(fractionToEpochMs(2, 100, 300), 300);
  });

  it("formats readable labels for all granularities and handles invalid timestamps", () => {
    assert.equal(formatWindowDateLabel(Number.NaN, "day", "en"), "");
    assert.equal(formatWindowDateLabel(Date.UTC(2022, 5, 15), "year", "en"), "2022");
    assert.ok(formatWindowDateLabel(Date.UTC(2022, 5, 15), "month", "en").includes("2022"));
    assert.ok(formatWindowDateLabel(Date.UTC(2022, 5, 15), "day", "en").includes("15"));
    assert.ok(formatWindowDateLabel(Date.UTC(2022, 5, 15, 14, 30), "hour", "en").includes("2022"));
    assert.match(formatWindowDateLabel(Date.UTC(2022, 5, 15, 14, 30), "minute", "en"), /30/);
    assert.match(formatWindowDateLabel(Date.UTC(2022, 5, 15, 14, 30, 45), "second", "en"), /45/);
  });
});

describe("buildTimeRangeFilter", () => {
  const baseBinding: TimeBinding = {
    property: "ts",
    valueKind: "epochMs",
    min: YEAR_2020,
    max: YEAR_2024,
    granularity: "year",
    window: { unit: "year", before: 0, after: 1 },
  };

  it("builds inclusive epochMs and epochS filters", () => {
    const startMs = Date.UTC(2021, 0, 1);
    const endMs = Date.UTC(2023, 0, 1);
    assert.deepEqual(buildTimeRangeFilter(baseBinding, { startMs, endMs }), [
      "all",
      [">=", ["to-number", ["get", "ts"]], startMs],
      ["<=", ["to-number", ["get", "ts"]], endMs],
    ]);
    assert.deepEqual(
      buildTimeRangeFilter(
        { ...baseBinding, valueKind: "epochS" },
        { startMs: endMs, endMs: startMs },
      ),
      [
        "all",
        [">=", ["to-number", ["get", "ts"]], startMs / 1000],
        ["<=", ["to-number", ["get", "ts"]], endMs / 1000],
      ],
    );
  });

  it("builds inclusive integer-guarded year filters", () => {
    const yearBinding: TimeBinding = {
      ...baseBinding,
      property: "construction_year",
      valueKind: "year",
    };
    const val = ["to-number", ["get", "construction_year"]];
    assert.deepEqual(
      buildTimeRangeFilter(yearBinding, {
        startMs: Date.UTC(2020, 0, 1),
        endMs: Date.UTC(2022, 0, 1),
      }),
      ["all", ["==", val, ["floor", val]], [">=", val, 2020], ["<=", val, 2022]],
    );
    // Mid-year start (Jul 2020) skips 2020's Jan 1 anchor, mid-year end (Jul 2022) includes 2022
    assert.deepEqual(
      buildTimeRangeFilter(yearBinding, {
        startMs: Date.UTC(2020, 6, 1),
        endMs: Date.UTC(2022, 6, 1),
      }),
      ["all", ["==", val, ["floor", val]], [">=", val, 2021], ["<=", val, 2022]],
    );
  });

  it("builds inclusive isoDate (10-char) and isoDateTime (19-char) filters aligned to stored precision", () => {
    // Exact UTC midnight bounds stay unchanged for isoDate
    assert.deepEqual(
      buildTimeRangeFilter(
        { ...baseBinding, valueKind: "isoDate" },
        { startMs: Date.UTC(2021, 2, 10), endMs: Date.UTC(2022, 5, 20) },
      ),
      [
        "all",
        [">=", ["slice", ["to-string", ["get", "ts"]], 0, 10], "2021-03-10"],
        ["<=", ["slice", ["to-string", ["get", "ts"]], 0, 10], "2022-06-20"],
      ],
    );
    // Mid-day start (08:30Z) excludes 2021-03-10 midnight so filter matches exact timestamp containment
    const startMs = Date.UTC(2021, 2, 10, 8, 30, 0);
    const endMs = Date.UTC(2022, 5, 20, 18, 45, 0);
    assert.deepEqual(
      buildTimeRangeFilter({ ...baseBinding, valueKind: "isoDate" }, { startMs, endMs }),
      [
        "all",
        [">=", ["slice", ["to-string", ["get", "ts"]], 0, 10], "2021-03-11"],
        ["<=", ["slice", ["to-string", ["get", "ts"]], 0, 10], "2022-06-20"],
      ],
    );
    assert.deepEqual(
      buildTimeRangeFilter({ ...baseBinding, valueKind: "isoDateTime" }, { startMs, endMs }),
      [
        "all",
        [">=", ["slice", ["to-string", ["get", "ts"]], 0, 19], "2021-03-10T08:30:00"],
        ["<=", ["slice", ["to-string", ["get", "ts"]], 0, 19], "2022-06-20T18:45:00"],
      ],
    );
    // Sub-second start rounds up to the next second; sub-second end rounds down
    assert.deepEqual(
      buildTimeRangeFilter(
        { ...baseBinding, valueKind: "isoDateTime" },
        { startMs: startMs + 500, endMs: endMs + 500 },
      ),
      [
        "all",
        [">=", ["slice", ["to-string", ["get", "ts"]], 0, 19], "2021-03-10T08:30:01"],
        ["<=", ["slice", ["to-string", ["get", "ts"]], 0, 19], "2022-06-20T18:45:00"],
      ],
    );
  });
});

describe("KML TimeSpan visibility predicates", () => {
  it("evaluates point-in-time and brushed-window overlap accurately", () => {
    const bounded = { begin: 100, end: 200 };
    const openEnded = { begin: 200, end: null };
    const instant = { begin: 150, end: 150 };

    assert.equal(isTimeSpanVisibleAtInstant(bounded, 100), true);
    assert.equal(isTimeSpanVisibleAtInstant(bounded, 200), false);
    assert.equal(isTimeSpanVisibleAtInstant(openEnded, 200), true);

    assert.equal(isTimeSpanVisibleInWindow(bounded, { startMs: 50, endMs: 99 }), false);
    assert.equal(isTimeSpanVisibleInWindow(bounded, { startMs: 50, endMs: 100 }), true);
    assert.equal(isTimeSpanVisibleInWindow(bounded, { startMs: 150, endMs: 250 }), true);
    assert.equal(isTimeSpanVisibleInWindow(bounded, { startMs: 200, endMs: 300 }), false);

    assert.equal(isTimeSpanVisibleInWindow(openEnded, { startMs: 100, endMs: 199 }), false);
    assert.equal(isTimeSpanVisibleInWindow(openEnded, { startMs: 100, endMs: 200 }), true);

    assert.equal(isTimeSpanVisibleInWindow(instant, { startMs: 100, endMs: 149 }), false);
    assert.equal(isTimeSpanVisibleInWindow(instant, { startMs: 150, endMs: 150 }), true);
    assert.equal(isTimeSpanVisibleInWindow(instant, { startMs: Number.NaN, endMs: 200 }), false);
  });
});

describe("Time Slider plugin integration with brushed window", () => {
  afterEach(() => {
    __resetBoundFilterScheduleForTests();
    useAppStore.setState({ layers: [] });
  });

  it("switches bound vector layers and KML frames between range window and single-step/cumulative modes", () => {
    const vectorLayer: GeoLibreLayer = {
      id: "events",
      name: "Events",
      type: "geojson",
      source: { type: "geojson" },
      visible: true,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      geojson: {
        type: "FeatureCollection",
        features: [
          {
            type: "Feature",
            properties: { date: "2020-01-01" },
            geometry: { type: "Point", coordinates: [0, 0] },
          },
          {
            type: "Feature",
            properties: { date: "2022-01-01" },
            geometry: { type: "Point", coordinates: [1, 1] },
          },
        ],
      },
      metadata: {
        timeBinding: {
          property: "date",
          valueKind: "isoDate",
          min: YEAR_2020,
          max: YEAR_2024,
          granularity: "year",
          cumulative: true,
          window: { unit: "year", before: 0, after: 1 },
        } satisfies TimeBinding,
      },
    };
    const kmlA: GeoLibreLayer = {
      id: "kml-a",
      name: "KML A",
      type: "geojson",
      source: { type: "geojson" },
      visible: false,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      metadata: { timeSpan: { begin: Date.UTC(2020, 0, 1), end: Date.UTC(2022, 0, 1) } },
    };
    const kmlB: GeoLibreLayer = {
      id: "kml-b",
      name: "KML B",
      type: "geojson",
      source: { type: "geojson" },
      visible: false,
      opacity: 1,
      style: { ...DEFAULT_LAYER_STYLE },
      metadata: { timeSpan: { begin: Date.UTC(2022, 0, 1), end: Date.UTC(2024, 0, 1) } },
    };

    let currentDate = new Date(YEAR_2020);
    const control = {
      getState: () => ({
        startDate: new Date(YEAR_2020),
        endDate: new Date(YEAR_2024),
        currentDate,
        granularity: "year" as const,
      }),
      getConfig: () => ({
        startDate: new Date(YEAR_2020).toISOString(),
        endDate: new Date(YEAR_2024).toISOString(),
        currentDate: currentDate.toISOString(),
        granularity: "year" as const,
        granularities: ["year", "month", "day"],
        sources: [],
      }),
      goTo: (date: Date) => {
        currentDate = date;
      },
      setRange: () => {},
      setGranularities: () => {},
    } as unknown as TimeSliderControl;

    useAppStore.setState({ layers: [vectorLayer, kmlA, kmlB] });
    __reconcileBoundLayersForTests(control);

    // Activate a brushed window spanning 2021..2023 (touches both KML frames)
    __resetBoundFilterScheduleForTests();
    __setActiveTimeWindowForTests(control, {
      startMs: Date.UTC(2021, 0, 1),
      endMs: Date.UTC(2023, 0, 1),
    });

    assert.deepEqual(__getActiveTimeWindowForTests(), {
      startMs: Date.UTC(2021, 0, 1),
      endMs: Date.UTC(2023, 0, 1),
    });
    const layersAfterWindow = useAppStore.getState().layers;
    assert.deepEqual(layersAfterWindow[0].timeFilter, [
      "all",
      [">=", ["slice", ["to-string", ["get", "date"]], 0, 10], "2021-01-01"],
      ["<=", ["slice", ["to-string", ["get", "date"]], 0, 10], "2023-01-01"],
    ]);
    assert.equal(layersAfterWindow[1].visible, true);
    assert.equal(layersAfterWindow[2].visible, true);

    // Disable window mode: cumulative mode & point-in-time KML visibility resume cleanly
    __resetBoundFilterScheduleForTests();
    currentDate = new Date(Date.UTC(2021, 0, 1));
    __setActiveTimeWindowForTests(control, null);

    assert.equal(__getActiveTimeWindowForTests(), null);
    const layersAfterReset = useAppStore.getState().layers;
    assert.deepEqual(layersAfterReset[0].timeFilter, [
      "all",
      [">=", ["slice", ["to-string", ["get", "date"]], 0, 10], "2020-01-01"],
      ["<", ["slice", ["to-string", ["get", "date"]], 0, 10], "2022-01-01"],
    ]);
    assert.equal(layersAfterReset[1].visible, true);
    assert.equal(layersAfterReset[2].visible, false);
  });
});

describe("TimeSliderHistogramOverlay DOM behavior", () => {
  function createDockFixture() {
    const win = new HappyWindow({ url: "http://localhost/" }) as unknown as Window &
      typeof globalThis;
    const doc = win.document;
    const layout = doc.createElement("div");
    layout.className = "maplibregl-time-slider-layout";
    const mapContainer = doc.createElement("div");
    const dock = doc.createElement("div");
    dock.className = "maplibregl-time-slider-dock";
    dock.innerHTML = `
      <div class="ts-left"></div>
      <div class="ts-axis">
        <div class="ts-axis-track">
          <div class="ts-ticks"></div>
          <div class="ts-marker"></div>
        </div>
      </div>
      <div class="ts-right">
        <div class="ts-pills"></div>
      </div>
    `;
    layout.append(mapContainer, dock);
    doc.body.appendChild(layout);

    const track = dock.querySelector<HTMLElement>(".ts-axis-track")!;
    track.getBoundingClientRect = () =>
      ({
        left: 100,
        right: 500,
        top: 0,
        bottom: 60,
        width: 400,
        height: 60,
        x: 100,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    return { win, doc, layout, mapContainer, dock, track };
  }

  it("locates the dock element scoped to a control's layout wrapper", () => {
    const { mapContainer, dock } = createDockFixture();
    const stubControl = {
      getMap: () => ({ getContainer: () => mapContainer }),
    } as unknown as TimeSliderControl;
    assert.equal(findTimeSliderDockElement(stubControl), dock);
  });

  it("hides cleanly on raster-only stacks and renders bars + draggable window when temporal data exists", () => {
    const { win, dock, track } = createDockFixture();
    let lastWindow: TimeWindowRange | null = null;
    const overlay = createTimeSliderHistogramOverlay({
      dock,
      tr: createPluginTranslator(null, "maplibre-gl-time-slider"),
      onWindowChange: (next) => {
        lastWindow = next;
        overlay?.update({
          histogram,
          window: next,
          currentDateMs: 200,
          granularity: "day",
          locale: "en",
        });
      },
    });
    assert.ok(overlay);

    // 1. Empty histogram (raster-only stack) hides the strip and keeps dock unexpanded
    const emptyHistogram = collectTemporalHistogram({ minMs: 0, maxMs: 1000, binCount: 10 });
    overlay.update({
      histogram: emptyHistogram,
      window: null,
      currentDateMs: 200,
      granularity: "day",
      locale: "en",
    });
    assert.equal(dock.classList.contains("geolibre-ts-has-histogram"), false);
    assert.equal(dock.querySelector<HTMLElement>(".geolibre-ts-histogram")?.hidden, true);
    assert.equal(dock.querySelector<HTMLElement>(".geolibre-ts-window-toggle")?.hidden, true);

    // 2. Populated histogram renders SVG bars and reveals toggle button
    const histogram = collectTemporalHistogram({
      minMs: 0,
      maxMs: 1000,
      binCount: 10,
      timestamps: [50, 150, 250, 260, 850],
    });
    overlay.update({
      histogram,
      window: null,
      currentDateMs: 200,
      granularity: "day",
      locale: "en",
    });
    assert.equal(dock.classList.contains("geolibre-ts-has-histogram"), true);
    assert.equal(dock.querySelectorAll(".geolibre-ts-histogram-bar").length, 10);
    const toggleBtn = dock.querySelector<HTMLButtonElement>(".geolibre-ts-window-toggle")!;
    assert.equal(toggleBtn.hidden, false);

    // 3. Clicking toggle enables window mode around currentDateMs (200..450)
    toggleBtn.click();
    assert.deepEqual(lastWindow, { startMs: 200, endMs: 450 });
    assert.equal(dock.classList.contains("geolibre-ts-window-active"), true);

    // 4. Dragging the selection translates the window without firing track mousedown
    let trackMouseDownFired = false;
    track.addEventListener("mousedown", () => {
      trackMouseDownFired = true;
    });
    const selectionEl = dock.querySelector<HTMLElement>(".geolibre-ts-window-selection")!;
    selectionEl.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true, clientX: 200 }));
    win.dispatchEvent(new win.MouseEvent("mousemove", { bubbles: true, clientX: 280 }));
    win.dispatchEvent(new win.MouseEvent("mouseup", { bubbles: true }));
    assert.equal(trackMouseDownFired, false);
    // +80px on 400px track = +200ms -> [400, 650]
    assert.deepEqual(lastWindow, { startMs: 400, endMs: 650 });

    // 5. Dragging the end handle resizes the window
    const endHandle = dock.querySelector<HTMLElement>(".geolibre-ts-window-handle--end")!;
    endHandle.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true, clientX: 360 }));
    win.dispatchEvent(new win.MouseEvent("mousemove", { bubbles: true, clientX: 460 }));
    win.dispatchEvent(new win.MouseEvent("mouseup", { bubbles: true }));
    // clientX 460 on [100..500] = 0.9 * 1000 = 900
    assert.deepEqual(lastWindow, { startMs: 400, endMs: 900 });

    // 6. Full range expands to [0, 1000]
    dock.querySelector<HTMLButtonElement>(".geolibre-ts-window-full")!.click();
    assert.deepEqual(lastWindow, { startMs: 0, endMs: 1000 });

    // 7. Reset exits window mode back to null
    dock.querySelector<HTMLButtonElement>(".geolibre-ts-window-reset")!.click();
    assert.equal(lastWindow, null);
    assert.equal(dock.classList.contains("geolibre-ts-window-active"), false);

    // 8. Shift+drag on the track brushes a fresh window
    track.dispatchEvent(
      new win.MouseEvent("mousedown", { bubbles: true, shiftKey: true, clientX: 140 }),
    );
    win.dispatchEvent(new win.MouseEvent("mousemove", { bubbles: true, clientX: 300 }));
    win.dispatchEvent(new win.MouseEvent("mouseup", { bubbles: true }));
    // 140 -> 0.1 (100ms), 300 -> 0.5 (500ms)
    assert.deepEqual(lastWindow, { startMs: 100, endMs: 500 });

    // 9. Keyboard Escape exits window mode
    selectionEl.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(lastWindow, null);

    // 10. Destroy cleans up all injected DOM and classes
    overlay.destroy();
    assert.equal(dock.querySelector(".geolibre-ts-histogram"), null);
    assert.equal(dock.querySelector(".geolibre-ts-window-layer"), null);
    assert.equal(dock.querySelector(".geolibre-ts-window-toggle"), null);
    assert.equal(dock.classList.contains("geolibre-ts-has-histogram"), false);
  });

  it("handles Shift+drag on selection, right-click guard, touchcancel, handle key propagation, and empty-data exit controls", () => {
    const { win, dock, track } = createDockFixture();
    const histogram = collectTemporalHistogram({
      minMs: 0,
      maxMs: 1000,
      binCount: 10, // step = 100ms
      timestamps: [100, 300, 500, 700, 900],
    });
    let currentWindow: TimeWindowRange | null = { startMs: 200, endMs: 600 };
    const overlay = createTimeSliderHistogramOverlay({
      dock,
      tr: createPluginTranslator(null, "maplibre-gl-time-slider"),
      onWindowChange: (next) => {
        currentWindow = next;
        overlay?.update({
          histogram,
          window: next,
          currentDateMs: 200,
          granularity: "day",
          locale: "en",
        });
      },
    });
    assert.ok(overlay);
    overlay.update({
      histogram,
      window: currentWindow,
      currentDateMs: 200,
      granularity: "day",
      locale: "en",
    });

    const selectionEl = dock.querySelector<HTMLElement>(".geolibre-ts-window-selection")!;
    const startHandle = dock.querySelector<HTMLElement>(".geolibre-ts-window-handle--start")!;
    const toggleBtn = dock.querySelector<HTMLButtonElement>(".geolibre-ts-window-toggle")!;
    const resetBtn = dock.querySelector<HTMLButtonElement>(".geolibre-ts-window-reset")!;

    // 1. ArrowRight on startHandle resizes [200, 600] -> [300, 600] without bubbling to selectionEl
    startHandle.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    assert.deepEqual(currentWindow, { startMs: 300, endMs: 600 });

    // ArrowRight directly on selectionEl translates [300, 600] -> [400, 700]
    selectionEl.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    assert.deepEqual(currentWindow, { startMs: 400, endMs: 700 });

    // 2. Shift+drag on selectionEl translates instead of collapsing to a new brush
    selectionEl.dispatchEvent(
      new win.MouseEvent("mousedown", { bubbles: true, shiftKey: true, button: 0, clientX: 260 }),
    );
    win.dispatchEvent(new win.MouseEvent("mousemove", { bubbles: true, clientX: 300 }));
    win.dispatchEvent(new win.MouseEvent("mouseup", { bubbles: true }));
    // +40px on 400px track = +100ms -> [500, 800]
    assert.deepEqual(currentWindow, { startMs: 500, endMs: 800 });

    // 3. Shift+right-click on track does NOT start a brush
    track.dispatchEvent(
      new win.MouseEvent("mousedown", { bubbles: true, shiftKey: true, button: 2, clientX: 120 }),
    );
    assert.deepEqual(currentWindow, { startMs: 500, endMs: 800 });
    assert.equal(dock.classList.contains("geolibre-ts-dragging"), false);

    // 4. touchcancel cleans up active drag state and geolibre-ts-dragging class
    selectionEl.dispatchEvent(
      new win.TouchEvent("touchstart", {
        bubbles: true,
        touches: [{ clientX: 300 } as Touch],
      }),
    );
    assert.equal(dock.classList.contains("geolibre-ts-dragging"), true);
    win.dispatchEvent(new win.TouchEvent("touchcancel", { bubbles: true }));
    assert.equal(dock.classList.contains("geolibre-ts-dragging"), false);

    // 5. Empty histogram while window is active hides bars but keeps exit controls visible
    const emptyHistogram = collectTemporalHistogram({ minMs: 0, maxMs: 1000, binCount: 10 });
    overlay.update({
      histogram: emptyHistogram,
      window: currentWindow,
      currentDateMs: 200,
      granularity: "day",
      locale: "en",
    });
    assert.equal(dock.querySelector<HTMLElement>(".geolibre-ts-histogram")?.hidden, true);
    assert.equal(toggleBtn.hidden, false);
    assert.equal(dock.querySelector<HTMLElement>(".geolibre-ts-window-layer")?.hidden, false);
    assert.equal(dock.querySelector<HTMLElement>(".geolibre-ts-window-badge")?.hidden, false);

    // Clicking reset exits window mode cleanly even while histogram data is empty
    resetBtn.click();
    assert.equal(currentWindow, null);

    // 6. Sampled tile histograms prefix the badge count with ~ to indicate approximation
    overlay.update({
      histogram: { ...histogram, sampled: true },
      window: { startMs: 0, endMs: 1000 },
      currentDateMs: 200,
      granularity: "day",
      locale: "en",
    });
    assert.ok(
      dock.querySelector<HTMLElement>(".geolibre-ts-window-range")?.textContent?.includes("(~5"),
    );

    overlay.destroy();
  });
});

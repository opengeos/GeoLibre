import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  bandOptionsFromResults,
  downsampleSteps,
  ordinalSteps,
  type PixelTimeSeriesResult,
  queryPixelTimeSeries,
  registerPixelSeriesReader,
  seriesToFeatureCollection,
  stepAxisIndices,
  valueAtBand,
} from "../packages/plugins/src/plugins/time-slider-pixel-series";
import { provideTimeSliderRuntime } from "../packages/plugins/src/time-slider-state";

describe("downsampleSteps", () => {
  it("keeps every step when under the cap", () => {
    const steps = [new Date("2000-01-01"), new Date("2001-01-01")];
    const result = downsampleSteps(steps, 10);
    assert.equal(result.truncated, false);
    assert.deepEqual(result.steps, steps);
  });

  it("downsamples to the cap, preserving the endpoints", () => {
    const steps = Array.from({ length: 100 }, (_, i) => new Date(2000 + i, 0, 1));
    const result = downsampleSteps(steps, 5);
    assert.equal(result.truncated, true);
    assert.equal(result.steps.length, 5);
    assert.equal(result.steps[0].getTime(), steps[0].getTime());
    assert.equal(
      result.steps[result.steps.length - 1].getTime(),
      steps[steps.length - 1].getTime(),
    );
  });

  it("coerces a non-positive cap to the first step", () => {
    const steps = [new Date("2000-01-01"), new Date("2001-01-01")];
    const result = downsampleSteps(steps, 0);
    assert.equal(result.steps.length, 1);
    assert.equal(result.truncated, true);
    // Guards the cap===1 path: a NaN index would leave steps[0] undefined.
    assert.ok(result.steps[0] instanceof Date);
    assert.equal(result.steps[0].getTime(), steps[0].getTime());
  });
});

describe("ordinalSteps", () => {
  // A sparse acquisition series: irregular gaps that a start/end/granularity
  // range would step straight over.
  const dates = [
    new Date("2023-01-28"),
    new Date("2023-02-20"),
    new Date("2023-03-27"),
    new Date("2023-05-27"),
  ];

  it("visits every listed date at the default interval", () => {
    assert.deepEqual(ordinalSteps(dates, 1), dates);
  });

  it("strides the list when the timeline steps more than one entry", () => {
    assert.deepEqual(ordinalSteps(dates, 2), [dates[0], dates[2]]);
  });

  it("coerces a non-positive or non-finite interval to every entry", () => {
    assert.deepEqual(ordinalSteps(dates, 0), dates);
    // A NaN stride would otherwise never advance the loop.
    assert.deepEqual(ordinalSteps(dates, Number.NaN), dates);
  });

  it("returns nothing for an empty date list", () => {
    assert.deepEqual(ordinalSteps([], 1), []);
  });
});

describe("valueAtBand", () => {
  const point = {
    date: "2000-01-01",
    timestamp: 946684800000,
    url: "https://x/2000.tif",
    bands: [
      { index: 1, name: "red", value: 10, isNodata: false },
      { index: 2, name: "nir", value: 20, isNodata: false },
      { index: 3, name: "qa", value: -9999, isNodata: true },
    ],
  };

  it("returns the value for the requested band", () => {
    assert.equal(valueAtBand(point, 2), 20);
  });

  it("returns null for a nodata band so it charts as a gap", () => {
    assert.equal(valueAtBand(point, 3), null);
  });

  it("returns null when the band is missing (failed read)", () => {
    assert.equal(valueAtBand({ ...point, bands: [] }, 1), null);
    assert.equal(valueAtBand(point, 9), null);
  });

  it("returns null for a non-finite value so it never blanks the chart", () => {
    const nan = {
      ...point,
      bands: [{ index: 1, name: "red", value: NaN, isNodata: false }],
    };
    assert.equal(valueAtBand(nan, 1), null);
  });
});

describe("bandOptionsFromResults", () => {
  const make = (bands: { index: number; name: string | null }[]) =>
    ({
      lngLat: [0, 0],
      series: [],
      bands,
      defaultBandIndex: bands[0]?.index ?? null,
      stepCount: 0,
      originalStepCount: 0,
      truncated: false,
    }) as PixelTimeSeriesResult;

  it("unions bands across results, ascending by index, filling names", () => {
    const options = bandOptionsFromResults([
      make([{ index: 2, name: null }]),
      make([
        { index: 1, name: "red" },
        { index: 2, name: "nir" },
      ]),
    ]);
    assert.deepEqual(options, [
      { index: 1, name: "red" },
      { index: 2, name: "nir" },
    ]);
  });

  it("keeps the first non-null name when both results supply one", () => {
    const options = bandOptionsFromResults([
      make([{ index: 1, name: "red" }]),
      make([{ index: 1, name: "nir" }]),
    ]);
    assert.deepEqual(options, [{ index: 1, name: "red" }]);
  });

  it("returns an empty list with no results", () => {
    assert.deepEqual(bandOptionsFromResults([]), []);
  });
});

describe("seriesToFeatureCollection", () => {
  const result: PixelTimeSeriesResult = {
    lngLat: [-122.5, 45.5],
    bands: [
      { index: 1, name: "red" },
      { index: 2, name: "nir" },
    ],
    defaultBandIndex: 1,
    stepCount: 2,
    originalStepCount: 2,
    truncated: false,
    series: [
      {
        sourceId: "landsat",
        sourceName: "Landsat",
        points: [
          {
            date: "2000-01-01",
            timestamp: 946684800000,
            url: "https://x/2000.tif",
            bands: [
              { index: 1, name: "red", value: 10, isNodata: false },
              { index: 2, name: "nir", value: 20, isNodata: false },
            ],
          },
          {
            date: "2001-01-01",
            timestamp: 978307200000,
            url: "https://x/2001.tif",
            bands: [],
          },
        ],
      },
    ],
  };

  it("emits one feature per (location, source, step, band) in long format", () => {
    const collection = seriesToFeatureCollection([{ label: "Point 1", result }]);
    // 2 bands for step 1, plus a single placeholder row for the empty step 2.
    assert.equal(collection.features.length, 3);
    for (const feature of collection.features) {
      assert.equal(feature.geometry.type, "Point");
      assert.deepEqual(feature.geometry.coordinates, [-122.5, 45.5]);
    }
  });

  it("carries the label, date, source, band, value, and nodata flag", () => {
    const collection = seriesToFeatureCollection([{ label: "Point 1", result }]);
    assert.deepEqual(collection.features[0].properties, {
      label: "Point 1",
      lng: -122.5,
      lat: 45.5,
      date: "2000-01-01",
      source: "Landsat",
      band: 1,
      band_name: "red",
      value: 10,
      is_nodata: false,
    });
    // The empty (failed) step still emits a row with null band/value and an
    // unknown (null) nodata flag.
    const last = collection.features[2].properties;
    assert.equal(last?.date, "2001-01-01");
    assert.equal(last?.band, null);
    assert.equal(last?.value, null);
    assert.equal(last?.is_nodata, null);
  });

  it("emits features for every labeled location", () => {
    const collection = seriesToFeatureCollection([
      { label: "Point 1", result },
      { label: "Point 2", result },
    ]);
    assert.equal(collection.features.length, 6);
    assert.equal(collection.features[3].properties?.label, "Point 2");
  });
});

describe("stepAxisIndices", () => {
  // A monthly cube's axis (mid-month), stepped by a month-granularity timeline.
  const axis = [Date.UTC(2000, 0, 16), Date.UTC(2000, 1, 15), Date.UTC(2000, 2, 16)];

  it("snaps each timeline step to the nearest slice, as the slider does", () => {
    const steps = [new Date(Date.UTC(2000, 0, 1)), new Date(Date.UTC(2000, 2, 1))];
    assert.deepEqual(stepAxisIndices(steps, axis), { perStep: [0, 1], unique: [0, 1] });
  });

  it("reads a slice once when several steps snap to it", () => {
    // A daily timeline over a monthly cube.
    const steps = [1, 5, 10].map((day) => new Date(Date.UTC(2000, 0, day)));
    assert.deepEqual(stepAxisIndices(steps, axis), { perStep: [0, 0, 0], unique: [0] });
  });

  it("marks steps unreadable when the axis has no usable value", () => {
    const steps = [new Date(Date.UTC(2000, 0, 1))];
    assert.deepEqual(stepAxisIndices(steps, [Number.NaN]), { perStep: [-1], unique: [] });
  });
});

describe("queryPixelTimeSeries", () => {
  it("reads each step of a timeline range", async () => {
    type Runtime = Parameters<typeof provideTimeSliderRuntime>[0];
    const control = {
      getSources: () => [{ id: "stack", name: "Stack", type: "xyz", url: "unused" }],
      getState: () => ({
        startDate: new Date("2020-01-01T00:00:00Z"),
        endDate: new Date("2020-03-01T00:00:00Z"),
        interval: 1,
        granularity: "month",
      }),
    };
    provideTimeSliderRuntime({
      getActiveTimeSliderControl: () => control,
      applyTimeSliderConfig: () => false,
    } as unknown as Runtime);
    const unregister = registerPixelSeriesReader(() => async (date) => ({
      url: "https://example.com/stack",
      bands: [{ index: 1, name: null, value: date.getUTCMonth(), isNodata: false }],
    }));
    try {
      const result = await queryPixelTimeSeries([0, 0]);
      assert.deepEqual(
        result.series[0].points.map((point) => [point.date, point.bands[0].value]),
        [
          ["2020-01-01", 0],
          ["2020-02-01", 1],
          ["2020-03-01", 2],
        ],
      );
    } finally {
      unregister();
      provideTimeSliderRuntime({
        getActiveTimeSliderControl: () => null,
        applyTimeSliderConfig: () => false,
      } as unknown as Runtime);
    }
  });
});

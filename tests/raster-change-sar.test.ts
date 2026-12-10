import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CHANGE_NODATA,
  SAR_NODATA,
  approxTransformRow,
  bandDifference,
  dualPolRgb,
  floodMap,
  mosaicRasters,
  ndviChange,
  parseEpsgCode,
  polygonizeRaster,
  RASTER_TOOLS,
  readRasterData,
  reprojectRaster,
  runRasterToolClientAsync,
  sarDbConvert,
  speckleFilter,
  transitionMatrix,
  type RasterData,
} from "@geolibre/processing";
import type { MultiPolygon, Polygon, Position } from "geojson";

/** A north-up test raster in EPSG:32617 with 10 m pixels. */
function makeRaster(
  bands: number[][],
  width: number,
  height: number,
  overrides: Partial<RasterData> = {},
): RasterData {
  return {
    bands: bands.map((b) => Float32Array.from(b)),
    width,
    height,
    originX: 500000,
    originY: 4100000,
    resX: 10,
    resY: 10,
    nodata: null,
    geoKeys: {
      GTModelTypeGeoKey: 1,
      GTRasterTypeGeoKey: 1,
      ProjectedCSTypeGeoKey: 32617,
    },
    ...overrides,
  };
}

describe("change detection", () => {
  it("differences one band of two dates and propagates NoData", () => {
    const before = makeRaster([[1, 2, 3, -1]], 4, 1, { nodata: -1 });
    const after = makeRaster([[2, 2, 1, 5]], 4, 1);
    const { raster } = bandDifference(before, after, {});
    assert.deepEqual([...raster.bands[0]], [1, 0, -2, CHANGE_NODATA]);
  });

  it("computes percent, ratio and log-ratio change", () => {
    const before = makeRaster([[10, 0, 4]], 3, 1);
    const after = makeRaster([[15, 5, 0.4]], 3, 1);
    const pct = bandDifference(before, after, { mode: "percent" }).raster.bands[0];
    assert.equal(pct[0], 50);
    assert.equal(pct[1], CHANGE_NODATA); // divide by zero
    const ratio = bandDifference(before, after, { mode: "ratio" }).raster.bands[0];
    assert.ok(Math.abs(ratio[0] - 1.5) < 1e-6);
    const db = bandDifference(before, after, { mode: "log-ratio" }).raster.bands[0];
    assert.ok(Math.abs(db[2] - -10) < 1e-5);
  });

  it("classifies change beyond a threshold (a ratio is compared to 1)", () => {
    const before = makeRaster([[10, 10, 10]], 3, 1);
    const after = makeRaster([[13, 10.5, 6]], 3, 1);
    const diff = bandDifference(before, after, {
      output: "classified",
      threshold: 1,
    });
    assert.deepEqual([...diff.raster.bands[0]], [1, 0, -1]);
    const ratio = bandDifference(before, after, {
      mode: "ratio",
      output: "classified",
      threshold: 0.2,
    });
    assert.deepEqual([...ratio.raster.bands[0]], [1, 0, -1]);
    assert.match(diff.messages.join("\n"), /Increase: 1 px, decrease: 1 px, no change: 1 px/);
  });

  it("rejects rasters on different grids", () => {
    const a = makeRaster([[1, 2]], 2, 1);
    assert.throws(() => bandDifference(a, makeRaster([[1, 2, 3]], 3, 1), {}), /same grid/);
    assert.throws(
      () => bandDifference(a, makeRaster([[1, 2]], 2, 1, { originX: 500005 }), {}),
      /same pixel grid/,
    );
  });

  it("computes NDVI change with a sensor preset and classifies loss/gain", () => {
    // NAIP layout: red = band 1, NIR = band 4.
    const before = makeRaster([[0.1, 0.1], [0], [0], [0.5, 0.2]], 2, 1);
    const after = makeRaster([[0.4, 0.1], [0], [0], [0.4, 0.6]], 2, 1);
    const diff = ndviChange(before, after, {
      sensor: "naip",
      output: "difference",
    });
    const ndvi = (r: number, n: number) => (n - r) / (n + r);
    assert.ok(Math.abs(diff.raster.bands[0][0] - (ndvi(0.4, 0.4) - ndvi(0.1, 0.5))) < 1e-6);
    const cls = ndviChange(before, after, {
      sensor: "naip",
      output: "classified",
      threshold: 0.2,
    });
    assert.deepEqual([...cls.raster.bands[0]], [-1, 1]);
  });

  it("requires custom band numbers for the Custom sensor", () => {
    const r = makeRaster([[1], [2]], 1, 1);
    assert.throws(() => ndviChange(r, r, { sensor: "custom" }), /band number/);
    const ok = ndviChange(r, r, {
      sensor: "custom",
      red: 1,
      nir: 2,
      output: "difference",
    });
    assert.equal(ok.raster.bands[0][0], 0);
  });

  /** A Sentinel-2 stack [B2, B3, B4, B8, B11, B12] with values in red (B4) and NIR (B8) only. */
  function sentinel2Stack(red: number[], nir: number[]): RasterData {
    const empty = red.map(() => 0);
    return makeRaster([empty, empty, red, nir, empty, empty], red.length, 1);
  }

  it("needs each date's reflectance offset when the dates span Sentinel-2 baseline 04.00", async () => {
    // Before at processing baseline 03.xx (DN = 10000 x reflectance), after at
    // 04.00 or later (DN = 10000 x reflectance + 1000). Pixel 0 is stable at red
    // 0.05, NIR 0.40 (NDVI 0.778); pixel 1 loses vegetation (after: red 0.10,
    // NIR 0.25, NDVI 0.429).
    const before = sentinel2Stack([500, 500], [4000, 4000]);
    const after = sentinel2Stack([1500, 2000], [5000, 3500]);
    const params = { sensor: "sentinel2", output: "classified" };

    // Raw values move the stable pixel from NDVI 0.778 to 0.538, past the 0.2 threshold.
    const raw = ndviChange(before, after, { ...params, output: "difference" });
    assert.ok(Math.abs(raw.raster.bands[0][0] - (3500 / 6500 - 3500 / 4500)) < 1e-6);
    assert.deepEqual([...ndviChange(before, after, params).raster.bands[0]], [-1, -1]);

    const reflectance = {
      before_scale: 0.0001,
      before_offset: 0,
      after_scale: 0.0001,
      after_offset: -0.1,
    };
    const diff = ndviChange(before, after, { ...params, ...reflectance, output: "difference" });
    assert.ok(Math.abs(diff.raster.bands[0][0]) < 1e-6);
    assert.ok(Math.abs(diff.raster.bands[0][1] - (0.15 / 0.35 - 0.35 / 0.45)) < 1e-6);
    const cls = ndviChange(before, after, { ...params, ...reflectance });
    assert.deepEqual([...cls.raster.bands[0]], [0, -1]);
    const log = cls.messages.join("\n");
    assert.match(log, /Reflectance: before = 0\.0001 × value, after = 0\.0001 × value - 0\.1\./);
    assert.match(log, /Vegetation loss: 1 px, gain: 0 px, stable: 1 px/);

    // The client dispatcher, which the dialog's browser run calls, passes them through.
    const result = await runRasterToolClientAsync(
      "ndvi-change",
      { raster: before, rasters: { after_path: after } },
      { ...params, ...reflectance },
    );
    assert.equal(result.kind, "raster");
    if (result.kind !== "raster") return;
    assert.deepEqual([...result.raster.bands[0]], [0, -1]);
  });

  it("leaves every pixel as it was with the default reflectance conversion", async () => {
    // Raw values, reflectance, a zero sum, negative values and a sign flip.
    const before = sentinel2Stack([0.1, 500, 0, 0.3, -0.02, 7, 3], [0.5, 4000, 0, 0.3, 0.01, 3, 1]);
    const after = sentinel2Stack(
      [0.4, 1500, 0.2, 0.1, 0.05, 2, 1],
      [0.4, 5000, 0, 0.6, 0.02, 9, 3],
    );
    // NDVI change from the raw values, as computed before the conversion existed.
    const rawNdvi = (r: number, n: number) => (n + r === 0 ? Number.NaN : (n - r) / (n + r));
    const [r0, n0, r1, n1] = [before.bands[2], before.bands[3], after.bands[2], after.bands[3]];
    const expected = [
      ...Float32Array.from(r0, (_, i) => {
        const d = rawNdvi(r1[i], n1[i]) - rawNdvi(r0[i], n0[i]);
        return Number.isFinite(d) ? d : CHANGE_NODATA;
      }),
    ];

    const params = { sensor: "sentinel2", output: "difference" };
    for (const reflectance of [
      {},
      { before_scale: 1, before_offset: 0, after_scale: 1, after_offset: 0 },
    ]) {
      const out = ndviChange(before, after, { ...params, ...reflectance });
      assert.deepEqual([...out.raster.bands[0]], expected);
      assert.deepEqual(out.messages, ["NDVI bands: red 3, NIR 4."]);
    }

    // The tool's own defaults, and cleared fields, through the client dispatcher.
    const tool = RASTER_TOOLS.find((t) => t.id === "ndvi-change")!;
    const defaults = Object.fromEntries(tool.parameters.map((p) => [p.id, p.default]));
    const cleared = { before_scale: "", before_offset: "", after_scale: "", after_offset: "" };
    for (const form of [defaults, { ...defaults, ...cleared }]) {
      const result = await runRasterToolClientAsync(
        "ndvi-change",
        { raster: before, rasters: { after_path: after } },
        { ...form, output: "difference" },
      );
      assert.equal(result.kind, "raster");
      if (result.kind !== "raster") return;
      assert.deepEqual([...result.raster.bands[0]], expected);
    }
  });

  it("keeps a pixel that is 0 in both bands NoData once an offset is set", () => {
    // Pixel 0 is fill in a before raster saved without a NoData value. Converted,
    // it would have an NDVI of 0 and read as a gain against the after raster.
    const before = sentinel2Stack([0, 1500], [0, 5000]);
    const after = sentinel2Stack([1500, 1500], [5000, 5000]);
    const params = {
      sensor: "sentinel2",
      output: "classified",
      before_scale: 0.0001,
      before_offset: -0.1,
      after_scale: 0.0001,
      after_offset: -0.1,
    };
    const out = ndviChange(before, after, params);
    assert.deepEqual([...out.raster.bands[0]], [CHANGE_NODATA, 0]);
    assert.match(out.messages.join("\n"), /Vegetation loss: 0 px, gain: 0 px, stable: 1 px/);

    // A raster that declares NoData marks its fill with that value, so there 0
    // in both bands is data: reflectance -0.1 in each, an NDVI of 0, a gain.
    const declared = ndviChange({ ...before, nodata: 65535 }, after, params);
    assert.deepEqual([...declared.raster.bands[0]], [1, 0]);
  });

  it("makes a converted NDVI outside -1 to 1 NoData rather than a change", () => {
    // Both dates at Sentinel-2 baseline 04.00, every before pixel stable at red
    // 0.05 and NIR 0.40 (NDVI 0.778). After conversion, pixel 0 has red -0.05
    // and NIR 0.0501: red + NIR is 0.0001, so its NDVI would be 1001, a gain.
    // Pixel 1 has red 0.05 and NIR -0.0001, an NDVI of -1.004. Pixel 2's red
    // converts to exactly 0, an NDVI of exactly 1, which counts. Pixel 3 is
    // unchanged.
    const before = sentinel2Stack([1500, 1500, 1500, 1500], [5000, 5000, 5000, 5000]);
    const after = sentinel2Stack([500, 1500, 1000, 1500], [1501, 999, 5000, 5000]);
    const params = {
      sensor: "sentinel2",
      before_scale: 0.0001,
      before_offset: -0.1,
      after_scale: 0.0001,
      after_offset: -0.1,
    };
    const cls = ndviChange(before, after, { ...params, output: "classified" });
    assert.deepEqual([...cls.raster.bands[0]], [CHANGE_NODATA, CHANGE_NODATA, 1, 0]);
    assert.match(cls.messages.join("\n"), /Vegetation loss: 0 px, gain: 1 px, stable: 1 px/);
    const diff = ndviChange(before, after, { ...params, output: "difference" });
    assert.equal(diff.raster.bands[0][0], CHANGE_NODATA);
    assert.equal(diff.raster.bands[0][1], CHANGE_NODATA);
    assert.ok(Math.abs(diff.raster.bands[0][2] - (1 - 0.35 / 0.45)) < 1e-6);
  });

  it("computes a converted pixel whose raw bands sum to 0 but are not both 0", () => {
    // Raw red -0.125 and NIR 0.125 convert, with an offset of 0.25, to 0.125 and
    // 0.375: an NDVI of 0.5, the same as the after date's, so no change. Only 0
    // in both bands is fill.
    const before = sentinel2Stack([-0.125], [0.125]);
    const after = sentinel2Stack([0.125], [0.375]);
    const out = ndviChange(before, after, {
      sensor: "sentinel2",
      output: "difference",
      before_offset: 0.25,
    });
    assert.deepEqual([...out.raster.bands[0]], [0]);
  });

  it("rejects a reflectance scale at or below 0 and an offset that is not a number", () => {
    const r = makeRaster([[1], [2]], 1, 1);
    const params = { sensor: "custom", red: 1, nir: 2 };
    assert.throws(
      () => ndviChange(r, r, { ...params, after_scale: 0 }),
      /after reflectance scale must be greater than 0/,
    );
    assert.throws(
      () => ndviChange(r, r, { ...params, before_scale: -0.0001 }),
      /before reflectance scale must be greater than 0/,
    );
    assert.throws(
      () => ndviChange(r, r, { ...params, before_offset: Number.NaN }),
      /before reflectance offset must be a number/,
    );
  });

  it("cross-tabulates a transition matrix and codes transitions", () => {
    const before = makeRaster([[1, 1, 2, 2, 3, 0]], 6, 1, { nodata: 0 });
    const after = makeRaster([[1, 2, 2, 3, 3, 1]], 6, 1);
    const { raster, matrix, messages } = transitionMatrix(before, after, {});
    assert.deepEqual(matrix.classes, [1, 2, 3]);
    assert.deepEqual(matrix.counts, [
      [1, 1, 0],
      [0, 1, 1],
      [0, 0, 1],
    ]);
    assert.equal(matrix.total, 5);
    assert.equal(matrix.multiplier, 10);
    assert.deepEqual([...raster.bands[0]], [11, 12, 22, 23, 33, CHANGE_NODATA]);
    assert.match(messages[0], /2 of 5 px changed class \(40\.00%\)/);
    assert.equal(messages[1], "from\\to,1,2,3");
  });

  it("widens the transition code for class values of 10 and above", () => {
    const before = makeRaster([[10, 3]], 2, 1);
    const after = makeRaster([[3, 12]], 2, 1);
    const { raster, matrix } = transitionMatrix(before, after, {});
    assert.equal(matrix.multiplier, 100);
    assert.deepEqual([...raster.bands[0]], [1003, 312]);
  });

  it("rejects non-integer classes in a transition matrix", () => {
    const a = makeRaster([[1.5]], 1, 1);
    assert.throws(() => transitionMatrix(a, a, {}), /integer class/);
  });
});

describe("SAR utilities", () => {
  it("converts linear power to dB and back, masking non-positive values", () => {
    const linear = makeRaster([[1, 0.1, 0, 0.01]], 4, 1);
    const db = sarDbConvert(linear, { direction: "to-db" });
    assert.deepEqual(
      [...db.bands[0]].map((v) => Math.round(v * 1e4) / 1e4),
      [0, -10, SAR_NODATA, -20],
    );
    const back = sarDbConvert(makeRaster([[0, -10, -20]], 3, 1), {
      direction: "to-linear",
    });
    assert.ok(Math.abs(back.bands[0][1] - 0.1) < 1e-7);
    const amp = sarDbConvert(makeRaster([[0.1]], 1, 1), {
      quantity: "amplitude",
    });
    assert.ok(Math.abs(amp.bands[0][0] - -20) < 1e-5);
  });

  it("Lee filter leaves a constant image unchanged and smooths speckle", () => {
    const flat = makeRaster([Array(25).fill(0.2)], 5, 5);
    const out = speckleFilter(flat, { method: "lee", size: 3 }).raster.bands[0];
    for (const v of out) assert.ok(Math.abs(v - 0.2) < 1e-7);

    // Deterministic multiplicative speckle around 0.1 (unit-mean noise).
    const n = 31 * 31;
    let seed = 7;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const noisy = Array.from({ length: n }, () => 0.1 * -Math.log(1 - rand()));
    const raster = makeRaster([noisy], 31, 31);
    const variance = (a: ArrayLike<number>) => {
      let s = 0;
      let s2 = 0;
      for (let i = 0; i < a.length; i += 1) {
        s += a[i];
        s2 += a[i] * a[i];
      }
      const m = s / a.length;
      return s2 / a.length - m * m;
    };
    for (const method of ["lee", "refined-lee"]) {
      const filtered = speckleFilter(raster, { method, enl: 1 }).raster.bands[0];
      assert.ok(
        variance(filtered) < variance(noisy) / 3,
        `${method} should cut the speckle variance`,
      );
    }
  });

  it("refined Lee preserves a step edge better than a plain box mean", () => {
    // Left half 0.02 (water), right half 0.5 (land), no noise.
    const w = 14;
    const h = 9;
    const values = Array.from({ length: w * h }, (_, i) => (i % w < 7 ? 0.02 : 0.5));
    const out = speckleFilter(makeRaster([values], w, h), {
      method: "refined-lee",
      enl: 4.4,
    }).raster.bands[0];
    // Pixels next to the edge keep their own side's value.
    const row = 4;
    assert.ok(Math.abs(out[row * w + 6] - 0.02) < 1e-6, `left of edge: ${out[row * w + 6]}`);
    assert.ok(Math.abs(out[row * w + 7] - 0.5) < 1e-6, `right of edge: ${out[row * w + 7]}`);
  });

  it("speckle-filters dB input in linear space and returns dB", () => {
    const db = makeRaster([[-5, -10, -15, -20, -6, -12, -18, -9, -16]], 3, 3);
    const out = speckleFilter(db, { method: "lee", size: 3, units: "db" }).raster.bands[0];
    const linear = sarDbConvert(db, { direction: "to-linear" });
    const expected = sarDbConvert(
      speckleFilter(linear, { method: "lee", size: 3, units: "linear" }).raster,
      { direction: "to-db" },
    ).bands[0];
    for (let i = 0; i < out.length; i++) assert.ok(Math.abs(out[i] - expected[i]) < 1e-5);
  });

  it("builds a dual-pol RGB from VV/VH bands with dB stretches", () => {
    // VV = 0.1 (-10 dB), VH = 0.01 (-20 dB): ratio 10 dB.
    const vvvh = makeRaster(
      [
        [0.1, 0],
        [0.01, 0.01],
      ],
      2,
      1,
    );
    const { raster } = dualPolRgb(vvvh, null, {});
    const [r, g, b] = raster.bands;
    assert.equal(raster.nodata, 0);
    assert.equal(r[0], 1 + Math.round(((-10 + 25) / 25) * 254));
    assert.equal(g[0], 1 + Math.round(((-20 + 30) / 25) * 254));
    assert.equal(b[0], 1 + Math.round((10 / 15) * 254));
    // VV = 0 has no dB value: NoData in every channel.
    assert.deepEqual([r[1], g[1], b[1]], [0, 0, 0]);
  });

  it("takes VH from a separate raster and validates stretch ranges", () => {
    const vv = makeRaster([[-10]], 1, 1);
    const vh = makeRaster([[-20]], 1, 1);
    const { raster } = dualPolRgb(vv, vh, { units: "db" });
    assert.equal(raster.bands[1][0], 1 + Math.round((10 / 25) * 254));
    assert.throws(() => dualPolRgb(vv, vh, { units: "db", vv_min: 0, vv_max: -5 }), /max > min/);
    const defaults = Object.fromEntries(
      RASTER_TOOLS.find((tool) => tool.id === "sar-rgb")!
        .parameters.filter((parameter) => parameter.default !== undefined)
        .map((parameter) => [parameter.id, parameter.default]),
    );
    assert.equal(defaults.vh_band, undefined);
    assert.equal(
      dualPolRgb(vv, vh, { ...defaults, units: "db" }).raster.bands[1][0],
      raster.bands[1][0],
    );
    assert.throws(() => dualPolRgb(vv, vh, { vh_band: 2 }), /band/i);
  });

  it("maps water with a single-date threshold", () => {
    const post = makeRaster([[-25, -10, -18.5, SAR_NODATA]], 4, 1, {
      nodata: SAR_NODATA,
    });
    const { raster, messages } = floodMap(post, null, { units: "db" });
    assert.deepEqual([...raster.bands[0]], [1, 0, 1, 255]);
    assert.match(messages[1], /Water: 2 px/);
  });

  it("separates new flooding from permanent water with a pre-event image", () => {
    // dB values: permanent water, new flood, wet but barely darker, dry.
    const pre = makeRaster([[-22, -8, -17, -9]], 4, 1);
    const post = makeRaster([[-24, -21, -19, -9]], 4, 1);
    const { raster } = floodMap(post, pre, {
      units: "db",
      threshold_db: -18,
      change_db: 3,
    });
    assert.deepEqual([...raster.bands[0]], [1, 2, 0, 0]);
    // Linear input is converted to dB first: 0.001 = -30 dB.
    const lin = floodMap(makeRaster([[0.001, 0.5]], 2, 1), null, {});
    assert.deepEqual([...lin.raster.bands[0]], [1, 0]);
  });
});

describe("raster warp and mosaic guards", () => {
  it("accepts EPSG codes only for client reprojection", () => {
    assert.equal(parseEpsgCode("EPSG:3857"), 3857);
    assert.equal(parseEpsgCode(" epsg : 4326 "), 4326);
    assert.equal(parseEpsgCode("32617"), 32617);
    assert.throws(() => parseEpsgCode("+proj=longlat"), /EPSG codes only/);
    assert.throws(() => parseEpsgCode(""), /required/);
  });

  it("refuses to reproject a raster without a CRS", async () => {
    const raster = makeRaster([[1, 2, 3, 4]], 2, 2, { geoKeys: {} });
    await assert.rejects(() => reprojectRaster(raster, { dst_crs: "EPSG:4326" }), /no CRS/);
  });

  it("interpolates exactly along a straight scanline in the approximate transformer", () => {
    const n = 40;
    const xs = Float64Array.from({ length: n }, (_, i) => i + 0.5);
    const ys = new Float64Array(n).fill(3.5);
    const exact = (x: Float64Array, y: Float64Array, ok: Uint8Array) => {
      for (let i = 0; i < x.length; i += 1) {
        x[i] = 2 * x[i] + 1;
        y[i] = y[i] - 1;
        ok[i] = 1;
      }
    };
    const ok = approxTransformRow(xs, ys, exact, 0.125);
    for (let i = 0; i < n; i += 1) {
      assert.equal(ok[i], 1);
      assert.ok(Math.abs(xs[i] - (2 * (i + 0.5) + 1)) < 1e-9);
      assert.ok(Math.abs(ys[i] - 2.5) < 1e-12);
    }
  });

  it("splits a curved scanline until the error is within tolerance", () => {
    const n = 101;
    const xs = Float64Array.from({ length: n }, (_, i) => i);
    const ys = new Float64Array(n);
    const f = (x: number) => (x * x) / 50;
    const exact = (x: Float64Array, y: Float64Array, ok: Uint8Array) => {
      for (let i = 0; i < x.length; i += 1) {
        y[i] = f(x[i]);
        ok[i] = 1;
      }
    };
    approxTransformRow(xs, ys, exact, 0.125);
    for (let i = 0; i < n; i += 1) assert.ok(Math.abs(ys[i] - f(i)) <= 0.125 + 1e-9);
  });

  it("rejects mosaic inputs off the first raster's pixel grid", () => {
    const a = makeRaster([[1, 2]], 2, 1);
    const shifted = makeRaster([[1, 2]], 2, 1, { originX: 500005 });
    assert.throws(() => mosaicRasters([a, shifted], "first"), /same pixel grid/);
    assert.throws(() => mosaicRasters([a], "first"), /at least two/);
    assert.throws(() => mosaicRasters([a, a], "mean"), /Unsupported merge method/);
  });
});

describe("polygonize topology", () => {
  const signedArea = (ring: Position[]) => {
    let area = 0;
    for (let i = 0; i + 1 < ring.length; i += 1) {
      area += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
    }
    return area / 2;
  };

  const assertSimpleRing = (ring: Position[], label: string) => {
    assert.ok(ring.length >= 4, `${label}: ring must have at least 4 vertices`);
    assert.deepEqual(ring[0], ring[ring.length - 1], `${label}: ring must be closed`);
    const seen = new Set<string>();
    for (let i = 0; i < ring.length - 1; i += 1) {
      const key = `${ring[i][0]},${ring[i][1]}`;
      assert.equal(seen.has(key), false, `${label}: ring must not revisit vertex ${key}`);
      seen.add(key);
    }
  };

  it("separates diagonal pixels with 4-connectivity and emits a MultiPolygon with 8", () => {
    const raster = makeRaster([[1, 0, 0, 1]], 2, 2, { nodata: 0 });
    const four = polygonizeRaster(raster, { connectivity: "4" }).geojson.features;
    const eight = polygonizeRaster(raster, { connectivity: "8" }).geojson.features;
    assert.equal(four.length, 2);
    for (const f of four) {
      assert.equal(f.geometry.type, "Polygon");
      const ring = (f.geometry as Polygon).coordinates[0];
      assertSimpleRing(ring, "4-conn square");
      assert.ok(signedArea(ring) > 0, "exterior ring must be CCW");
    }

    assert.equal(eight.length, 1);
    assert.equal(eight[0].geometry.type, "MultiPolygon");
    const mp = eight[0].geometry as MultiPolygon;
    assert.equal(mp.coordinates.length, 2, "two diagonal pixels form two simple exterior shells");
    for (const [idx, poly] of mp.coordinates.entries()) {
      assert.equal(poly.length, 1, `part ${idx} has no holes`);
      assertSimpleRing(poly[0], `8-conn part ${idx}`);
      assert.equal(signedArea(poly[0]), 100, `part ${idx} covers one 10x10 pixel`);
    }
  });

  it("emits counter-clockwise exteriors, clockwise holes, and the field name requested", () => {
    const raster = makeRaster([[5, 5, 5, 5, 7, 5, 5, 5, 5]], 3, 3);
    const { geojson } = polygonizeRaster(raster, { field: "cls" });
    const outer = geojson.features[0];
    assert.equal(outer.properties!.cls, 5);
    assert.equal(outer.geometry.type, "Polygon");
    const [exterior, hole] = (outer.geometry as Polygon).coordinates;
    assertSimpleRing(exterior, "exterior");
    assertSimpleRing(hole, "hole");
    assert.ok(signedArea(exterior) > 0, "exterior ring should be counter-clockwise");
    assert.ok(signedArea(hole) < 0, "hole ring should be clockwise");
    assert.equal((outer.geometry as Polygon).coordinates.length, 2, "has the 7-pixel hole");
  });

  it("splits diagonal holes and corner-pinched holes into simple non-self-crossing rings", () => {
    // Two diagonal holes inside a 4x4 block.
    const twoHoles = makeRaster([[1, 1, 1, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1, 1, 1, 1]], 4, 4, {
      nodata: 0,
    });
    const twoRes = polygonizeRaster(twoHoles, { connectivity: "4" }).geojson.features;
    assert.equal(twoRes.length, 1);
    assert.equal(twoRes[0].geometry.type, "Polygon");
    const twoCoords = (twoRes[0].geometry as Polygon).coordinates;
    assert.equal(twoCoords.length, 3, "1 exterior + 2 simple holes");
    assertSimpleRing(twoCoords[0], "4x4 exterior");
    assert.equal(signedArea(twoCoords[0]), 1600);
    for (const hole of twoCoords.slice(1)) {
      assertSimpleRing(hole, "diagonal hole");
      assert.equal(signedArea(hole), -100);
    }

    // Corner notch touching a hole at one saddle vertex.
    const pinched = makeRaster([[1, 1, 1, 1, 0, 1, 1, 1, 0]], 3, 3, { nodata: 0 });
    const pinchedRes = polygonizeRaster(pinched, { connectivity: "8" }).geojson.features;
    assert.equal(pinchedRes.length, 1);
    assert.equal(pinchedRes[0].geometry.type, "Polygon");
    const pinchedCoords = (pinchedRes[0].geometry as Polygon).coordinates;
    assert.equal(pinchedCoords.length, 2, "1 exterior + 1 simple hole");
    assertSimpleRing(pinchedCoords[0], "pinched exterior");
    assertSimpleRing(pinchedCoords[1], "pinched hole");
    assert.equal(signedArea(pinchedCoords[0]), 800);
    assert.equal(signedArea(pinchedCoords[1]), -100);
  });

  it("assigns holes to their containing shell for islands inside holes (including nested holes)", () => {
    // 7x7 grid: outer 7x7 ring of 1s, 5x5 hole of 0s, 3x3 island of 1s connected
    // diagonally at (5,5) to the outer frame, and a 1x1 hole of 0 inside the island!
    const grid = [
      1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 1, 1, 0, 1, 1, 1, 0, 1, 1, 0, 1, 0, 1, 0, 1, 1, 0, 1,
      1, 1, 0, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    ];
    const raster = makeRaster([grid], 7, 7, { nodata: 0 });
    const features = polygonizeRaster(raster, { connectivity: "8" }).geojson.features;
    assert.equal(features.length, 1, "8-connected island joins outer frame in one feature");
    assert.equal(features[0].geometry.type, "MultiPolygon");
    const mp = features[0].geometry as MultiPolygon;
    assert.equal(mp.coordinates.length, 2, "outer shell and island shell");

    const [outerPoly, islandPoly] = mp.coordinates;
    // Outer shell: 7x7 = 4900 m^2 with a 24-pixel hole (-2400 m^2, since (5,5) is 1).
    assert.equal(outerPoly.length, 2, "outer shell gets only the outer moat hole");
    assertSimpleRing(outerPoly[0], "outer shell");
    assertSimpleRing(outerPoly[1], "outer moat hole");
    assert.equal(signedArea(outerPoly[0]), 4900);
    assert.equal(signedArea(outerPoly[1]), -2400);

    // Island shell: 3x3 = 900 m^2 with the 1x1 center hole (-100 m^2).
    assert.equal(islandPoly.length, 2, "island shell gets the inner 1x1 hole");
    assertSimpleRing(islandPoly[0], "island shell");
    assertSimpleRing(islandPoly[1], "island center hole");
    assert.equal(signedArea(islandPoly[0]), 900);
    assert.equal(signedArea(islandPoly[1]), -100);
  });

  it("handles a long multi-shell rectangle with thousands of holes quickly", () => {
    // 2001x4 grid: 2000x3 rectangle with 999 alternating holes plus 1 diagonally
    // connected pixel at (3, 2000) so multi-shell hole assignment runs.
    const width = 2001;
    const height = 4;
    const grid = new Array<number>(width * height).fill(0);
    for (let r = 0; r < 3; r += 1) {
      for (let c = 0; c < 2000; c += 1) {
        grid[r * width + c] = 1;
      }
    }
    let expectedHoles = 0;
    for (let c = 1; c < 1999; c += 2) {
      grid[1 * width + c] = 0;
      expectedHoles += 1;
    }
    grid[3 * width + 2000] = 1;

    const raster = makeRaster([grid], width, height, { nodata: 0 });
    const start = performance.now();
    const features = polygonizeRaster(raster, { connectivity: "8" }).geojson.features;
    const elapsedMs = performance.now() - start;

    assert.equal(features.length, 1);
    assert.equal(features[0].geometry.type, "MultiPolygon");
    const mp = features[0].geometry as MultiPolygon;
    assert.equal(mp.coordinates.length, 2);
    assert.equal(mp.coordinates[0].length, 1 + expectedHoles);
    assert.equal(mp.coordinates[1].length, 1);
    assert.ok(
      elapsedMs < 1000,
      `expected simplified exterior containment (<1s), got ${elapsedMs}ms`,
    );
  });
});

describe("runRasterToolClientAsync", () => {
  it("returns vector results in the source CRS and in WGS84", async () => {
    const raster = makeRaster([[1, 1, 2, 2]], 2, 2);
    const result = await runRasterToolClientAsync("polygonize", { raster }, { connectivity: "4" });
    assert.equal(result.kind, "vector");
    if (result.kind !== "vector") return;
    assert.deepEqual((result.geojson as { crs?: unknown }).crs, {
      type: "name",
      properties: { name: "urn:ogc:def:crs:EPSG::32617" },
    });
    assert.ok(result.wgs84);
    const [lon, lat] = (result.wgs84.features[0].geometry as Polygon).coordinates[0][0];
    assert.ok(lon > -81.1 && lon < -80.9, `lon ${lon}`);
    assert.ok(lat > 37 && lat < 37.1, `lat ${lat}`);
  });

  it("routes change tools to their secondary raster and returns the matrix", async () => {
    const before = makeRaster([[1, 2]], 2, 1);
    const after = makeRaster([[2, 2]], 2, 1);
    const result = await runRasterToolClientAsync(
      "transition-matrix",
      { raster: before, rasters: { after_path: after } },
      {},
    );
    assert.equal(result.kind, "raster");
    if (result.kind !== "raster") return;
    assert.deepEqual(result.matrix?.counts, [
      [0, 1],
      [0, 1],
    ]);
    // The encoded GeoTIFF round-trips.
    const decoded = await readRasterData(result.bytes);
    assert.deepEqual([...decoded.bands[0]], [12, 22]);
  });

  it("explains a missing secondary input", async () => {
    const raster = makeRaster([[1]], 1, 1);
    await assert.rejects(
      () => runRasterToolClientAsync("ndvi-change", { raster }, {}),
      /Choose the after raster/,
    );
    await assert.rejects(
      () => runRasterToolClientAsync("zonal", { raster }, {}),
      /Choose the zones GeoJSON/,
    );
  });

  it("runs interpolation from a point layer without a raster", async () => {
    const points = {
      type: "FeatureCollection",
      features: [
        [0, 0, 1],
        [1, 0, 2],
        [0, 1, 3],
        [1, 1, 4],
      ].map(([x, y, z]) => ({
        type: "Feature",
        properties: { v: z },
        geometry: { type: "Point", coordinates: [x, y] },
      })),
    };
    const result = await runRasterToolClientAsync(
      "interpolate",
      { vectors: { input: points } },
      { field: "v", method: "idw", resolution: 0.5 },
    );
    assert.equal(result.kind, "raster");
    if (result.kind !== "raster") return;
    assert.equal(result.raster.width, 2);
    assert.equal(result.raster.height, 2);
    assert.equal(result.raster.geoKeys.GeographicTypeGeoKey, 4326);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildSpectralIndexExpression,
  getRasterTool,
  getSpectralIndex,
  rasterCalc,
  runRasterToolClient,
  supportsClientRaster,
  SPECTRAL_INDICES,
  TERRAIN_NODATA,
  type RasterData,
} from "@geolibre/processing";

/** Assert two numbers agree to `tolerance` (float32 output). */
function assertClose(actual: number, expected: number, tolerance = 1e-4): void {
  assert.ok(
    Math.abs(actual - expected) < tolerance,
    `expected ${expected} ± ${tolerance}, got ${actual}`,
  );
}

// The worked example: a pixel whose true reflectance is red 0.05, NIR 0.40.
const TRUE_NDVI = (0.4 - 0.05) / (0.4 + 0.05); // 0.778

/** Build a small in-memory raster for tests (top-left origin, 1-unit pixels). */
function makeRaster(
  bands: number[][],
  width = 1,
  height = 1,
  overrides: Partial<RasterData> = {},
): RasterData {
  return {
    bands: bands.map((b) => Float32Array.from(b)),
    width,
    height,
    originX: 0,
    originY: height,
    resX: 1,
    resY: 1,
    nodata: null,
    geoKeys: { GTModelTypeGeoKey: 2, GeographicTypeGeoKey: 4326 },
    ...overrides,
  };
}

/**
 * A Sentinel-2 stack (blue, green, red, NIR, SWIR1, SWIR2) of raw DN at
 * processing baseline 04.00 (reflectance × 10000 + 1000), saved without a
 * NoData value. Pixel 0 is fill: 0 in every band. Pixel 1 is the worked example
 * (red 0.05, NIR 0.40). Pixels 2 and 3 hold real zeros that are not fill: 0 in
 * blue, red and SWIR2 only, and 0 in NIR only.
 */
function zeroFillStack(): RasterData {
  return makeRaster(
    [
      [0, 1300, 0, 1300],
      [0, 1600, 1600, 1600],
      [0, 1500, 0, 1500],
      [0, 5000, 5000, 0],
      [0, 3000, 3000, 3000],
      [0, 2000, 0, 2000],
    ],
    4,
    1,
  );
}

/** Every way to set a reflectance conversion: scale, offset, or both. */
const CONVERSIONS = [
  { scale: 0.0001, offset: -0.1 },
  { scale: 0.0000275, offset: -0.2 },
  { scale: 0.0001 },
  { offset: -1000 },
];

/** The raw bytes of a band, so a comparison catches -0 versus 0 too. */
function bytesOf(band: Float32Array): Buffer {
  return Buffer.from(band.buffer, band.byteOffset, band.byteLength);
}

describe("spectral index expression builder", () => {
  it("registers the tool as client-capable", () => {
    assert.equal(supportsClientRaster("spectral-index"), true);
  });

  it("builds NDVI from the Sentinel-2 preset (red at stack pos 3, NIR at stack pos 4)", () => {
    const { expression, bands, index } = buildSpectralIndexExpression({
      index: "ndvi",
      sensor: "sentinel2",
    });
    assert.equal(expression, "(A4 - A3) / (A4 + A3)");
    assert.deepEqual(bands, [4, 3]);
    assert.equal(index.id, "ndvi");
  });

  it("builds NDVI from the Landsat 8/9 preset (red B4, NIR B5)", () => {
    const { expression } = buildSpectralIndexExpression({
      index: "ndvi",
      sensor: "landsat89",
    });
    assert.equal(expression, "(A5 - A4) / (A5 + A4)");
  });

  it("orders NDWI as (green - nir)", () => {
    const { expression } = buildSpectralIndexExpression({
      index: "ndwi",
      sensor: "sentinel2",
    });
    assert.equal(expression, "(A2 - A4) / (A2 + A4)");
  });

  it("threads the SAVI soil factor into the formula", () => {
    const { expression } = buildSpectralIndexExpression({
      index: "savi",
      sensor: "sentinel2",
      L: 0.25,
    });
    assert.equal(expression, "((A4 - A3) / (A4 + A3 + 0.25)) * (1 + 0.25)");
  });

  it("applies the reflectance scale to EVI's additive constants", () => {
    const { expression, bands } = buildSpectralIndexExpression({
      index: "evi",
      sensor: "sentinel2",
      scale: 0.0001,
    });
    assert.equal(
      expression,
      "2.5 * (((0.0001 * A4) - (0.0001 * A3)) / " +
        "((0.0001 * A4) + 6 * (0.0001 * A3) - 7.5 * (0.0001 * A1) + 1))",
    );
    assert.deepEqual(bands, [4, 3, 1]);
  });

  it("omits the scale factor when it is 1 (ratio cancels it)", () => {
    const { expression } = buildSpectralIndexExpression({
      index: "ndvi",
      sensor: "sentinel2",
      scale: 1,
    });
    assert.ok(!expression.includes("*"), expression);
  });

  it("adds the reflectance offset to every band (Sentinel-2 baseline 04.00+)", () => {
    const { expression, bands } = buildSpectralIndexExpression({
      index: "ndvi",
      sensor: "sentinel2",
      scale: 0.0001,
      offset: -0.1,
    });
    assert.equal(
      expression,
      "((0.0001 * A4 - 0.1) - (0.0001 * A3 - 0.1)) / ((0.0001 * A4 - 0.1) + (0.0001 * A3 - 0.1))",
    );
    assert.deepEqual(bands, [4, 3]);
  });

  it("writes Landsat Collection 2 Level-2 scaling with its -0.2 offset", () => {
    const { expression } = buildSpectralIndexExpression({
      index: "ndvi",
      sensor: "landsat89",
      scale: 0.0000275,
      offset: -0.2,
    });
    assert.equal(
      expression,
      "((0.0000275 * A5 - 0.2) - (0.0000275 * A4 - 0.2)) / " +
        "((0.0000275 * A5 - 0.2) + (0.0000275 * A4 - 0.2))",
    );
  });

  it("applies an offset without a scale, and writes a positive one as an addition", () => {
    assert.equal(
      buildSpectralIndexExpression({ index: "ndvi", sensor: "sentinel2", offset: -1000 })
        .expression,
      "((A4 - 1000) - (A3 - 1000)) / ((A4 - 1000) + (A3 - 1000))",
    );
    assert.equal(
      buildSpectralIndexExpression({ index: "savi", sensor: "sentinel2", offset: 0.05 }).expression,
      "(((A4 + 0.05) - (A3 + 0.05)) / ((A4 + 0.05) + (A3 + 0.05) + 0.5)) * (1 + 0.5)",
    );
  });

  it("gives today's expression exactly when the offset is 0 or left blank", () => {
    // The literals the builder produced before the offset existed.
    assert.equal(
      buildSpectralIndexExpression({ index: "ndvi", sensor: "sentinel2", offset: 0 }).expression,
      "(A4 - A3) / (A4 + A3)",
    );
    assert.equal(
      buildSpectralIndexExpression({
        index: "evi",
        sensor: "sentinel2",
        scale: 0.0001,
        offset: 0,
      }).expression,
      "2.5 * (((0.0001 * A4) - (0.0001 * A3)) / " +
        "((0.0001 * A4) + 6 * (0.0001 * A3) - 7.5 * (0.0001 * A1) + 1))",
    );
    // And for every index, scale, and way of leaving the offset unset.
    for (const index of SPECTRAL_INDICES) {
      for (const scale of [undefined, 1, 0.0001, 0.0000275]) {
        const base = { index: index.id, sensor: "landsat89", scale };
        const before = buildSpectralIndexExpression(base).expression;
        for (const offset of [0, -0, "", null, undefined]) {
          assert.equal(
            buildSpectralIndexExpression({ ...base, offset }).expression,
            before,
            `${index.id}, scale ${scale}, offset ${String(offset)}`,
          );
        }
      }
    }
  });

  it("defaults the tool to scale 1 and offset 0, so a default run is unchanged", () => {
    const tool = getRasterTool("spectral-index");
    const defaults = Object.fromEntries(
      (tool?.parameters ?? [])
        .filter((param) => param.default !== undefined)
        .map((param) => [param.id, param.default]),
    );
    assert.equal(defaults.scale, 1);
    assert.equal(defaults.offset, 0);
    assert.equal(buildSpectralIndexExpression(defaults).expression, "(A4 - A3) / (A4 + A3)");
  });

  it("masks zero fill only when a reflectance conversion is set", () => {
    const base = { index: "ndvi", sensor: "sentinel2" };
    for (const scale of [1, "", null, undefined]) {
      for (const offset of [0, -0, "", null, undefined]) {
        assert.equal(
          buildSpectralIndexExpression({ ...base, scale, offset }).maskZeroFill,
          false,
          `scale ${String(scale)}, offset ${String(offset)}`,
        );
      }
    }
    for (const conversion of CONVERSIONS) {
      assert.equal(
        buildSpectralIndexExpression({ ...base, ...conversion }).maskZeroFill,
        true,
        JSON.stringify(conversion),
      );
    }
  });

  it("resolves bands from manual inputs with the custom sensor", () => {
    const { expression, bands } = buildSpectralIndexExpression({
      index: "ndvi",
      sensor: "custom",
      red: 1,
      nir: 2,
    });
    assert.equal(expression, "(A2 - A1) / (A2 + A1)");
    assert.deepEqual(bands, [2, 1]);
  });

  it("throws when a required band is missing in custom mode", () => {
    assert.throws(
      () => buildSpectralIndexExpression({ index: "ndvi", sensor: "custom", red: 1 }),
      /Band "nir" is required/,
    );
  });

  it("throws when the sensor preset lacks a required band (NAIP + NDMI)", () => {
    // NAIP carries only R/G/B/NIR, so a SWIR-dependent index can't resolve.
    assert.throws(
      () => buildSpectralIndexExpression({ index: "ndmi", sensor: "naip" }),
      /naip preset does not include the "swir1" band/i,
    );
  });

  it("rejects an unknown index id", () => {
    assert.throws(
      () => buildSpectralIndexExpression({ index: "nope", sensor: "sentinel2" }),
      /Unknown spectral index/,
    );
  });

  it("exposes a value range and colormap for every index", () => {
    for (const index of SPECTRAL_INDICES) {
      assert.ok(index.range[0] < index.range[1], index.id);
      assert.ok(index.colormap.length > 0, index.id);
    }
    assert.equal(getSpectralIndex("ndvi")?.name.startsWith("NDVI"), true);
  });
});

describe("spectral index client compute", () => {
  it("computes NDVI over a multiband raster", () => {
    // 4 bands; band 3 = red = 2000, band 4 = nir = 6000 → (6000-2000)/8000 = 0.5
    const raster = makeRaster([[0], [0], [2000], [6000]]);
    const { raster: out, messages } = runRasterToolClient("spectral-index", raster, {
      index: "ndvi",
      sensor: "sentinel2",
    });
    assert.equal(out.bands.length, 1);
    assert.ok(Math.abs(out.bands[0][0] - 0.5) < 1e-6);
    assert.ok(messages.some((m) => m.includes("(A4 - A3)")));
  });

  it("recovers true NDVI from Sentinel-2 baseline 04.00+ DN with the -0.1 offset", () => {
    // Stored DN = reflectance * 10000 + 1000: red 0.05 -> 1500, NIR 0.40 -> 5000.
    const raster = makeRaster([[0], [0], [1500], [5000], [0], [0]]);
    const raw = runRasterToolClient("spectral-index", raster, {
      index: "ndvi",
      sensor: "sentinel2",
    });
    // Without the offset the index is biased low: 3500 / 6500.
    assertClose(raw.raster.bands[0][0], 3500 / 6500);
    assertClose(raw.raster.bands[0][0], 0.538, 1e-3);
    const corrected = runRasterToolClient("spectral-index", raster, {
      index: "ndvi",
      sensor: "sentinel2",
      scale: 0.0001,
      offset: -0.1,
    });
    assertClose(corrected.raster.bands[0][0], TRUE_NDVI);
    assertClose(corrected.raster.bands[0][0], 0.778, 1e-3);
  });

  it("recovers true NDVI from Landsat Collection 2 Level-2 DN", () => {
    // Stored DN = (reflectance + 0.2) / 0.0000275: red 0.05 -> 9091, NIR 0.40 -> 21818.
    const raster = makeRaster([[0], [0], [0], [9091], [21818], [0], [0]]);
    const raw = runRasterToolClient("spectral-index", raster, {
      index: "ndvi",
      sensor: "landsat89",
    });
    // Without the scale and offset the index is biased low: 12727 / 30909.
    assertClose(raw.raster.bands[0][0], 12727 / 30909);
    assertClose(raw.raster.bands[0][0], 0.412, 1e-3);
    const corrected = runRasterToolClient("spectral-index", raster, {
      index: "ndvi",
      sensor: "landsat89",
      scale: 0.0000275,
      offset: -0.2,
    });
    assertClose(corrected.raster.bands[0][0], TRUE_NDVI);
    assertClose(corrected.raster.bands[0][0], 0.778, 1e-3);
  });

  it("computes the same pixels as before when the offset is 0", () => {
    const raster = makeRaster(
      [
        [400, 900],
        [700, 1200],
        [500, 2100],
        [4000, 3300],
        [2600, 2900],
        [1500, 2400],
      ],
      2,
      1,
    );
    for (const index of ["ndvi", "evi", "savi"]) {
      const params = { index, sensor: "sentinel2", scale: 0.0001 };
      const before = runRasterToolClient("spectral-index", raster, params).raster.bands[0];
      const after = runRasterToolClient("spectral-index", raster, { ...params, offset: 0 }).raster
        .bands[0];
      assert.deepEqual(Array.from(after), Array.from(before), index);
    }
  });

  it("keeps a zero-fill pixel NoData when a reflectance conversion is set", () => {
    const stack = zeroFillStack();
    const ndvi = runRasterToolClient("spectral-index", stack, {
      index: "ndvi",
      sensor: "sentinel2",
      scale: 0.0001,
      offset: -0.1,
    }).raster;
    // Without the mask the fill converts to -0.1 in both bands, and NDVI comes
    // out as 0 / -0.2: a valid 0 instead of NoData.
    assert.equal(ndvi.nodata, TERRAIN_NODATA);
    assert.equal(ndvi.bands[0][0], TERRAIN_NODATA);
    assertClose(ndvi.bands[0][1], TRUE_NDVI);
    for (const conversion of CONVERSIONS) {
      for (const index of SPECTRAL_INDICES) {
        const out = runRasterToolClient("spectral-index", stack, {
          index: index.id,
          sensor: "sentinel2",
          ...conversion,
        }).raster;
        assert.equal(out.bands[0][0], TERRAIN_NODATA, `${index.id}, ${JSON.stringify(conversion)}`);
      }
    }
  });

  it("computes every pixel exactly as before at scale 1 and offset 0", () => {
    const stack = zeroFillStack();
    for (const index of SPECTRAL_INDICES) {
      for (const identity of [
        {},
        { scale: 1, offset: 0 },
        { scale: "", offset: "" },
        { scale: 1, offset: -0 },
      ]) {
        const params = { index: index.id, sensor: "sentinel2", ...identity };
        // The same expression through the calculator with the mask off.
        const before = rasterCalc(stack, {
          expression: buildSpectralIndexExpression(params).expression,
        }).bands[0];
        const after = runRasterToolClient("spectral-index", stack, params).raster.bands[0];
        assert.deepEqual(
          bytesOf(after),
          bytesOf(before),
          `${index.id}, ${JSON.stringify(identity)}`,
        );
      }
    }
    // The bytes main computed for this stack before the mask existed
    // (ddccefbe): NDVI [NoData, 0.538, 1, -1] and EVI [0, 2.058, 2.4995, 5.007].
    const fromMain = {
      ndvi: "003c1cc69ed8093f0000803f000080bf",
      evi: "00000000d4bb0340cff71f40b036a040",
    };
    for (const [index, hex] of Object.entries(fromMain)) {
      for (const identity of [{}, { scale: 1, offset: 0 }]) {
        const params = { index, sensor: "sentinel2", ...identity };
        const out = runRasterToolClient("spectral-index", stack, params).raster.bands[0];
        assert.equal(bytesOf(out).toString("hex"), hex, `${index}, ${JSON.stringify(identity)}`);
      }
    }
    const defaultFill = (index: string) =>
      runRasterToolClient("spectral-index", stack, { index, sensor: "sentinel2" }).raster
        .bands[0][0];
    // NDVI's fill is NoData because 0 / 0 is, and EVI's is still a valid 0
    // (2.5 × 0 / 1): a default run masks nothing new.
    assert.equal(defaultFill("ndvi"), TERRAIN_NODATA);
    assert.equal(defaultFill("evi"), 0);
  });

  it("still computes a pixel that is 0 in only some bands", () => {
    const stack = zeroFillStack();
    for (const conversion of CONVERSIONS) {
      for (const index of SPECTRAL_INDICES) {
        const params = { index: index.id, sensor: "sentinel2", ...conversion };
        const unmasked = rasterCalc(stack, {
          expression: buildSpectralIndexExpression(params).expression,
        }).bands[0];
        const out = runRasterToolClient("spectral-index", stack, params).raster.bands[0];
        // Only the fill pixel changes.
        assert.deepEqual(
          bytesOf(out.subarray(1)),
          bytesOf(unmasked.subarray(1)),
          `${index.id}, ${JSON.stringify(conversion)}`,
        );
      }
    }
    // A DN of 0 in one band is a reflectance of -0.1 at baseline 04.00: red at
    // pixel 2, NIR at pixel 3.
    const ndvi = runRasterToolClient("spectral-index", stack, {
      index: "ndvi",
      sensor: "sentinel2",
      scale: 0.0001,
      offset: -0.1,
    }).raster.bands[0];
    assertClose(ndvi[2], (0.4 + 0.1) / (0.4 - 0.1));
    assertClose(ndvi[3], (-0.1 - 0.05) / (-0.1 + 0.05));
  });

  it("errors when the index needs a band the raster lacks", () => {
    const raster = makeRaster([[1], [2]]); // only 2 bands
    assert.throws(
      () =>
        runRasterToolClient("spectral-index", raster, {
          index: "ndvi",
          sensor: "sentinel2", // needs band 4
        }),
      /only 2 band/,
    );
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildColorRampLut,
  compileRasterGlslShader,
  compileRasterWgslShader,
  detectRasterGpuBackend,
  detectRasterGpuBackendAsync,
  evaluateRasterShaderCpu,
  packRasterShaderUniforms,
  parseBandMathExpression,
  spectralIndexFormula,
} from "../packages/map/src/raster-shader-pipeline";

describe("raster-shader-pipeline", () => {
  it("parses valid band-math formulas and rejects unsafe or malformed syntax", () => {
    const ast = parseBandMathExpression("(b4 - b3) / (b4 + b3)");
    assert.equal(ast.type, "binary");
    assert.equal(ast.op, "/");

    assert.throws(() => parseBandMathExpression(""), /cannot be empty/i);
    assert.throws(() => parseBandMathExpression("eval(b1)"), /Unsupported function/i);
    assert.throws(() => parseBandMathExpression("b99 + 1"), /out of range/i);
    assert.throws(
      () => compileRasterWgslShader({ mode: "singleband", band: 0, min: 0, max: 1 }),
      /out of range/i,
    );
    assert.throws(
      () =>
        compileRasterGlslShader({ mode: "rgb", bands: [1, 2, 20], min: [0, 0, 0], max: [1, 1, 1] }),
      /out of range/i,
    );
    assert.throws(() => parseBandMathExpression("b1 + ; drop"), /Unexpected character/i);
    assert.throws(() => parseBandMathExpression("clamp(b1, 0)"), /expects 3 argument/i);
  });

  it("keeps bands 5..16 distinct across texture array slices, aligns uniforms, and preserves WGSL uniform control flow", () => {
    const swSpec = {
      mode: "band-math" as const,
      expression: "sqrt(b8 - b4) + 1000000000000000000000",
      min: 0,
      max: 100,
      stretch: "gamma" as const,
      gamma: 1.5,
      nodata: -9999,
      opacity: 0.9,
    };

    const wgsl = compileRasterWgslShader(swSpec);
    assert.match(wgsl, /texture_2d_array<f32>/);
    // b8 -> slice 1 alpha, b4 -> slice 0 alpha (distinct slices!)
    assert.match(wgsl, /sampleBandSlice\(1i, px\)\.a/);
    assert.match(wgsl, /sampleBandSlice\(0i, px\)\.a/);
    // sqrt clamps negative domain on GPU just like CPU
    assert.match(wgsl, /sqrt\(max\(0\.0,/);
    // Scientific notation literal must NOT produce invalid `1e+21.0`
    assert.doesNotMatch(wgsl, /1e\+21\.0/);
    // Uses textureSampleLevel + select so LUT lookup never violates WGSL uniform control flow
    assert.match(wgsl, /textureSampleLevel\(lutTex/);
    assert.match(wgsl, /return select\(/);
    // Texel-center LUT coordinate
    assert.match(wgsl, /\* 255\.0 \+ 0\.5\) \/ 256\.0/);

    const glsl = compileRasterGlslShader(swSpec);
    assert.match(glsl, /#version 300 es/);
    assert.match(glsl, /sampler2DArray u_rasterTex/);
    assert.match(glsl, /sampleBandSlice\(1, px\)\.a/);
    assert.match(glsl, /sampleBandSlice\(0, px\)\.a/);

    // Verify packed 16-float uniform layout matches GLSL vec4 slots 1:1
    const uniforms = packRasterShaderUniforms(swSpec);
    assert.equal(uniforms.length, 16);
    assert.equal(uniforms[0], 0); // u_range0.x = min0
    assert.equal(uniforms[1], 100); // u_range0.y = max0
    assert.equal(uniforms[2], 1.5); // u_range0.z = gamma
    assert.ok(Math.abs(uniforms[3] - 0.9) < 1e-5); // u_range0.w = opacity
    assert.equal(uniforms[4], -9999); // u_nodata.x = nodata
    assert.equal(uniforms[5], 1); // u_nodata.y = hasNodata
    assert.equal(uniforms[10], 1); // u_terrain.z = stretchCode (gamma = 1)
    assert.equal(uniforms[11], 2); // u_terrain.w = modeCode (band-math = 2)

    const rgbUniforms = packRasterShaderUniforms({
      mode: "rgb",
      bands: [4, 3, 2],
      min: [1, 2, 3],
      max: [10, 20, 30],
    });
    assert.deepEqual([...rgbUniforms.slice(12, 16)], [2, 20, 3, 30]); // u_rgbRange = [min1, max1, min2, max2]

    const rgbWgsl = compileRasterWgslShader({
      mode: "rgb",
      bands: [5, 3, 2],
      min: [0, 0, 0],
      max: [1, 1, 1],
      nodata: -9999,
    });
    assert.match(rgbWgsl, /isNoData\(sr\)/);
    assert.match(rgbWgsl, /sampleBandSlice\(1i, px\)\.r/);

    const hillshadeWgsl = compileRasterWgslShader({ mode: "hillshade", nodata: -9999 });
    assert.match(hillshadeWgsl, /if \(isNoData\(eC\)\)/);
    assert.match(hillshadeWgsl, /select\(rawL, eC, isNoData\(rawL\)\)/);
  });

  it("evaluates NDVI with source-band NoData masking, Float32 RGB NoData tolerance, and terrain neighbor fallback on CPU", () => {
    assert.equal(spectralIndexFormula("ndvi", [4, 3]), "(b4 - b3) / (b4 + b3)");
    const red = new Float32Array([100, 300, 0, -9999]);
    const nir = new Float32Array([300, 100, 0, 300]);
    const bands = [new Float32Array(4), new Float32Array(4), red, nir];

    const lut = buildColorRampLut(["#000000", "#ffffff"]);
    assert.equal(lut.length, 1024);
    assert.equal(lut[0], 0);
    assert.equal(lut[1020], 255);

    const out = evaluateRasterShaderCpu(bands, 2, 2, {
      mode: "spectral-index",
      preset: "ndvi",
      bands: [4, 3],
      min: -1,
      max: 1,
      nodata: -9999,
      rampColors: ["#000000", "#ffffff"],
    });

    // Pixel 0: (300 - 100) / 400 = +0.5 -> ~191
    assert.ok(Math.abs(out[0] - 191) <= 2);
    assert.equal(out[3], 255);
    // Pixel 1: -0.5 -> ~64
    assert.ok(Math.abs(out[4] - 64) <= 2);
    // Pixel 2: 0 / 0 safeDiv = 0 -> ~128
    assert.ok(Math.abs(out[8] - 128) <= 2);
    // Pixel 3: source red band is -9999 NoData -> masked transparent (alpha = 0)!
    assert.equal(out[15], 0);

    // Float32 RGB NoData tolerance (0.1 stored in Float32Array is 0.10000000149...)
    const rgbOut = evaluateRasterShaderCpu(
      [new Float32Array([0.1, 0.5]), new Float32Array([0.5, 0.5]), new Float32Array([0.5, 0.5])],
      2,
      1,
      {
        mode: "rgb",
        bands: [1, 2, 3],
        min: [0, 0, 0],
        max: [1, 1, 1],
        nodata: 0.1,
      },
    );
    assert.equal(rgbOut[3], 0);
    assert.equal(rgbOut[7], 255);

    // Flat DEM of 100 with west neighbor set to -9999 NoData: center must stay flat (~180), not spike!
    const dem = new Float32Array(9).fill(100);
    dem[3] = -9999; // west neighbor of center (idx 4)
    const shade = evaluateRasterShaderCpu([dem], 3, 3, {
      mode: "hillshade",
      azimuthDeg: 315,
      altitudeDeg: 45,
      cellSizeMeters: 30,
      nodata: -9999,
    });
    assert.equal(shade[3 * 4 + 3], 0); // NoData neighbor itself is transparent
    assert.ok(Math.abs(shade[4 * 4] - 180) <= 2); // Center stays flat ~180
    assert.equal(shade[4 * 4 + 3], 255);
  });

  it("reports CPU backend safely in Node headless runtime (sync and async)", async () => {
    assert.equal(detectRasterGpuBackend(), "cpu");
    assert.equal(await detectRasterGpuBackendAsync(), "cpu");
  });
});

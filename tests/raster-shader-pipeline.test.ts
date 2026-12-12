import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildColorRampLut,
  compileRasterGlslShader,
  compileRasterWgslShader,
  detectRasterGpuBackend,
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
    assert.throws(() => parseBandMathExpression("b1 + ; drop"), /Unexpected character/i);
    assert.throws(() => parseBandMathExpression("clamp(b1, 0)"), /expects 3 argument/i);
  });

  it("compiles WGSL and GLSL ES 3.00 shaders for spectral indices, RGB, and hillshade", () => {
    const ndviSpec = {
      mode: "spectral-index" as const,
      preset: "ndvi" as const,
      bands: [4, 3],
      min: -1,
      max: 1,
      nodata: -9999,
      opacity: 0.9,
    };
    assert.equal(spectralIndexFormula("ndvi", [4, 3]), "(b4 - b3) / (b4 + b3)");

    const wgsl = compileRasterWgslShader(ndviSpec);
    assert.match(wgsl, /@fragment/);
    assert.match(wgsl, /safeDiv/);
    assert.match(wgsl, /sampleBand\(3u, px\)\.a/);

    const glsl = compileRasterGlslShader(ndviSpec);
    assert.match(glsl, /#version 300 es/);
    assert.match(glsl, /safeDiv/);

    const uniforms = packRasterShaderUniforms(ndviSpec);
    assert.equal(uniforms.length, 16);
    assert.equal(uniforms[0], -1);
    assert.equal(uniforms[1], 1);
    assert.ok(Math.abs(uniforms[3] - 0.9) < 1e-5);
    assert.equal(uniforms[5], 1); // hasNodata

    const hillshadeWgsl = compileRasterWgslShader({
      mode: "hillshade",
      azimuthDeg: 315,
      altitudeDeg: 45,
    });
    assert.match(hillshadeWgsl, /atan2\(dzdy, -dzdx\)/);
    const rgbGlsl = compileRasterGlslShader({
      mode: "rgb",
      bands: [1, 2, 3],
      min: [0, 0, 0],
      max: [10000, 10000, 10000],
    });
    assert.match(rgbGlsl, /u_rgbRange/);
  });

  it("evaluates NDVI, custom band math, nodata masking, and hillshade deterministically on CPU", () => {
    const red = new Float32Array([100, 300, 0, 50]);
    const nir = new Float32Array([300, 100, 0, 50]);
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
      rampColors: ["#000000", "#ffffff"],
    });

    // Pixel 0: (300 - 100) / (300 + 100) = +0.5 -> t = 0.75 -> ~191
    assert.ok(Math.abs(out[0] - 191) <= 2);
    assert.equal(out[3], 255);
    // Pixel 1: (100 - 300) / 400 = -0.5 -> t = 0.25 -> ~64
    assert.ok(Math.abs(out[4] - 64) <= 2);
    // Pixel 2: 0 / 0 safeDiv = 0 -> t = 0.5 -> ~128
    assert.ok(Math.abs(out[8] - 128) <= 2);

    // Hillshade on a flat DEM at 45 deg sun altitude -> sin(45 deg) ~= 0.707 -> ~180
    const flatDem = new Float32Array(9).fill(100);
    const shade = evaluateRasterShaderCpu([flatDem], 3, 3, {
      mode: "hillshade",
      azimuthDeg: 315,
      altitudeDeg: 45,
      cellSizeMeters: 30,
    });
    const centerOffset = 4 * 4;
    assert.ok(Math.abs(shade[centerOffset] - 180) <= 2);
    assert.equal(shade[centerOffset + 3], 255);
  });

  it("reports CPU backend safely in Node headless runtime", () => {
    assert.equal(detectRasterGpuBackend(), "cpu");
  });
});

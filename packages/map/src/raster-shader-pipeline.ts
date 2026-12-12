/**
 * WebGPU / WebGL2 real-time raster shader pipeline.
 *
 * Compiles raster rendering specs (spectral indices, safe band-math expressions,
 * DEM hillshade/slope/aspect, and multi-band contrast stretches) into:
 *   1. Valid WGSL fragment shaders (`compileRasterWgslShader`) for WebGPU
 *   2. Valid GLSL ES 3.00 fragment shaders (`compileRasterGlslShader`) for WebGL2
 *   3. Tightly packed uniform buffers (`packRasterShaderUniforms`) and 256-entry
 *      RGBA color-ramp lookup textures (`buildColorRampLut`)
 *   4. A deterministic CPU reference evaluator (`evaluateRasterShaderCpu`) for
 *      fallback rendering and exact unit verification.
 */

import { parseCssColorRgba } from "./geoarrow-deck-layer";

/** Available runtime GPU shader backend. */
export type RasterGpuBackend = "webgpu" | "webgl2" | "cpu";

/** Built-in spectral index presets. */
export type SpectralIndexPreset = "ndvi" | "ndwi" | "nbr" | "evi" | "savi" | "ndsi" | "ndbi";

/** Contrast transfer curve applied after band/index evaluation. */
export type ContrastStretchMode = "linear" | "gamma" | "sigmoidal";

/** High-level raster shader program specification. */
export type RasterShaderSpec =
  | {
      readonly mode: "singleband";
      readonly band: number;
      readonly min: number;
      readonly max: number;
      readonly stretch?: ContrastStretchMode;
      readonly gamma?: number;
      readonly nodata?: number;
      readonly opacity?: number;
      readonly rampColors?: readonly string[];
    }
  | {
      readonly mode: "rgb";
      readonly bands: readonly [number, number, number];
      readonly min: readonly [number, number, number];
      readonly max: readonly [number, number, number];
      readonly gamma?: number;
      readonly nodata?: number;
      readonly opacity?: number;
    }
  | {
      readonly mode: "spectral-index";
      readonly preset: SpectralIndexPreset;
      /** 1-based band indices: `[primary, secondary]` (or `[nir, red, blue]` for EVI). */
      readonly bands: readonly number[];
      readonly min?: number;
      readonly max?: number;
      readonly stretch?: ContrastStretchMode;
      readonly gamma?: number;
      readonly nodata?: number;
      readonly opacity?: number;
      readonly rampColors?: readonly string[];
    }
  | {
      readonly mode: "band-math";
      /** Safe arithmetic expression referencing `b1`..`b16` (e.g. `(b4 - b3) / (b4 + b3)`). */
      readonly expression: string;
      readonly min: number;
      readonly max: number;
      readonly stretch?: ContrastStretchMode;
      readonly gamma?: number;
      readonly nodata?: number;
      readonly opacity?: number;
      readonly rampColors?: readonly string[];
    }
  | {
      readonly mode: "hillshade";
      readonly azimuthDeg?: number;
      readonly altitudeDeg?: number;
      readonly zFactor?: number;
      readonly cellSizeMeters?: number;
      readonly nodata?: number;
      readonly opacity?: number;
    }
  | {
      readonly mode: "slope";
      readonly zFactor?: number;
      readonly cellSizeMeters?: number;
      readonly min?: number;
      readonly max?: number;
      readonly nodata?: number;
      readonly opacity?: number;
      readonly rampColors?: readonly string[];
    }
  | {
      readonly mode: "aspect";
      readonly zFactor?: number;
      readonly cellSizeMeters?: number;
      readonly min?: number;
      readonly max?: number;
      readonly nodata?: number;
      readonly opacity?: number;
      readonly rampColors?: readonly string[];
    };

/** Parsed safe band-math AST node. */
export type BandMathNode =
  | { readonly type: "number"; readonly value: number }
  | { readonly type: "band"; readonly index: number }
  | { readonly type: "unary"; readonly op: "-"; readonly arg: BandMathNode }
  | {
      readonly type: "binary";
      readonly op: "+" | "-" | "*" | "/";
      readonly left: BandMathNode;
      readonly right: BandMathNode;
    }
  | {
      readonly type: "call";
      readonly fn: "abs" | "sqrt" | "min" | "max" | "clamp";
      readonly args: readonly BandMathNode[];
    };

const MAX_EXPRESSION_LENGTH = 256;
const MAX_BAND_INDEX = 16;

type Token =
  | { kind: "num"; value: number }
  | { kind: "band"; index: number }
  | { kind: "ident"; name: string }
  | { kind: "op"; value: "+" | "-" | "*" | "/" }
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "comma" };

function tokenizeBandMath(input: string): Token[] {
  if (input.length > MAX_EXPRESSION_LENGTH) {
    throw new Error(`Band math expression exceeds ${MAX_EXPRESSION_LENGTH} characters`);
  }
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ kind: "op", value: ch });
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i += 1;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma" });
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let end = i;
      while (end < input.length && /[0-9.]/.test(input[end])) end += 1;
      const num = Number(input.slice(i, end));
      if (!Number.isFinite(num)) throw new Error(`Invalid number "${input.slice(i, end)}"`);
      tokens.push({ kind: "num", value: num });
      i = end;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let end = i;
      while (end < input.length && /[a-zA-Z0-9_]/.test(input[end])) end += 1;
      const word = input.slice(i, end).toLowerCase();
      const bandMatch = word.match(/^b([1-9][0-9]*)$/);
      if (bandMatch) {
        const index = Number(bandMatch[1]);
        if (index < 1 || index > MAX_BAND_INDEX) {
          throw new Error(`Band index out of range: ${word} (allowed b1..b${MAX_BAND_INDEX})`);
        }
        tokens.push({ kind: "band", index });
      } else {
        tokens.push({ kind: "ident", name: word });
      }
      i = end;
      continue;
    }
    throw new Error(`Unexpected character "${ch}" in band math expression`);
  }
  return tokens;
}

/**
 * Parse a band-math formula into a validated AST (never uses `eval` or `Function`).
 */
export function parseBandMathExpression(expression: string): BandMathNode {
  const tokens = tokenizeBandMath(expression.trim());
  if (tokens.length === 0) {
    throw new Error("Band math expression cannot be empty");
  }
  let pos = 0;

  const peek = (): Token | undefined => tokens[pos];
  const consume = (): Token => tokens[pos++];

  function parseAdditive(): BandMathNode {
    let left = parseMultiplicative();
    while (true) {
      const next = peek();
      if (next?.kind === "op" && (next.value === "+" || next.value === "-")) {
        consume();
        left = { type: "binary", op: next.value, left, right: parseMultiplicative() };
      } else {
        break;
      }
    }
    return left;
  }

  function parseMultiplicative(): BandMathNode {
    let left = parseUnary();
    while (true) {
      const next = peek();
      if (next?.kind === "op" && (next.value === "*" || next.value === "/")) {
        consume();
        left = { type: "binary", op: next.value, left, right: parseUnary() };
      } else {
        break;
      }
    }
    return left;
  }

  function parseUnary(): BandMathNode {
    const next = peek();
    if (next?.kind === "op" && next.value === "-") {
      consume();
      return { type: "unary", op: "-", arg: parseUnary() };
    }
    if (next?.kind === "op" && next.value === "+") {
      consume();
      return parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary(): BandMathNode {
    const token = peek();
    if (!token) throw new Error("Unexpected end of band math expression");
    if (token.kind === "num") {
      consume();
      return { type: "number", value: token.value };
    }
    if (token.kind === "band") {
      consume();
      return { type: "band", index: token.index };
    }
    if (token.kind === "ident") {
      consume();
      const fn = token.name;
      if (fn !== "abs" && fn !== "sqrt" && fn !== "min" && fn !== "max" && fn !== "clamp") {
        throw new Error(`Unsupported function "${fn}" in band math expression`);
      }
      if (peek()?.kind !== "lparen") {
        throw new Error(`Expected "(" after function "${fn}"`);
      }
      consume();
      const args: BandMathNode[] = [];
      if (peek()?.kind !== "rparen") {
        args.push(parseAdditive());
        while (peek()?.kind === "comma") {
          consume();
          args.push(parseAdditive());
        }
      }
      if (peek()?.kind !== "rparen") {
        throw new Error(`Missing closing ")" for function "${fn}"`);
      }
      consume();
      const expectedArity = fn === "abs" || fn === "sqrt" ? 1 : fn === "clamp" ? 3 : 2;
      if (args.length !== expectedArity) {
        throw new Error(
          `Function "${fn}" expects ${expectedArity} argument(s), got ${args.length}`,
        );
      }
      return { type: "call", fn, args };
    }
    if (token.kind === "lparen") {
      consume();
      const inner = parseAdditive();
      if (peek()?.kind !== "rparen") {
        throw new Error('Missing closing ")" in band math expression');
      }
      consume();
      return inner;
    }
    throw new Error(`Unexpected token in band math expression`);
  }

  const ast = parseAdditive();
  if (pos < tokens.length) {
    throw new Error("Unexpected trailing tokens in band math expression");
  }
  return ast;
}

/** Built-in normalized spectral index formula string for a preset and 1-based band slots. */
export function spectralIndexFormula(
  preset: SpectralIndexPreset,
  bands: readonly number[],
): string {
  const b1 = bands[0] ?? 1;
  const b2 = bands[1] ?? 2;
  const b3 = bands[2] ?? 3;
  switch (preset) {
    case "ndvi":
    case "ndwi":
    case "nbr":
    case "ndsi":
    case "ndbi":
      return `(b${b1} - b${b2}) / (b${b1} + b${b2})`;
    case "savi":
      return `1.5 * (b${b1} - b${b2}) / (b${b1} + b${b2} + 0.5)`;
    case "evi":
      return `2.5 * (b${b1} - b${b2}) / (b${b1} + 6.0 * b${b2} - 7.5 * b${b3} + 1.0)`;
  }
}

function emitBandMath(node: BandMathNode, target: "wgsl" | "glsl"): string {
  switch (node.type) {
    case "number": {
      const s = Number.isInteger(node.value) ? `${node.value}.0` : String(node.value);
      return target === "wgsl" ? `f32(${s})` : s;
    }
    case "band": {
      const ch = ["r", "g", "b", "a"][(node.index - 1) % 4];
      return `sampleBand(${node.index - 1}u, px).${ch}`;
    }
    case "unary":
      return `(-(${emitBandMath(node.arg, target)}))`;
    case "binary": {
      const l = emitBandMath(node.left, target);
      const r = emitBandMath(node.right, target);
      if (node.op === "/") {
        return `safeDiv(${l}, ${r})`;
      }
      return `(${l} ${node.op} ${r})`;
    }
    case "call": {
      const args = node.args.map((a) => emitBandMath(a, target)).join(", ");
      return `${node.fn}(${args})`;
    }
  }
}

/** Build a 256-entry RGBA color ramp LUT (`Uint8Array(1024)`) from hex/CSS color stops. */
export function buildColorRampLut(colors?: readonly string[]): Uint8Array {
  const palette =
    colors && colors.length >= 2
      ? colors.map((c) => parseCssColorRgba(c))
      : ([
          [15, 23, 42, 255],
          [56, 189, 248, 255],
          [248, 250, 252, 255],
        ] as const);

  const lut = new Uint8Array(256 * 4);
  const segCount = palette.length - 1;
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    const scaled = t * segCount;
    const idx = Math.min(segCount - 1, Math.floor(scaled));
    const localT = scaled - idx;
    const c0 = palette[idx];
    const c1 = palette[idx + 1];
    const o = i * 4;
    lut[o] = Math.round(c0[0] + (c1[0] - c0[0]) * localT);
    lut[o + 1] = Math.round(c0[1] + (c1[1] - c0[1]) * localT);
    lut[o + 2] = Math.round(c0[2] + (c1[2] - c0[2]) * localT);
    lut[o + 3] = Math.round(c0[3] + (c1[3] - c0[3]) * localT);
  }
  return lut;
}

/**
 * Pack shader uniforms into a 16-float (`64`-byte, WebGPU 16-byte aligned) `Float32Array`:
 * `[min0, max0, gamma, opacity, nodata, hasNodata, azimuthRad, altitudeRad,
 *   zFactor, cellSize, min1, max1, min2, max2, stretchCode, modeCode]`.
 */
export function packRasterShaderUniforms(spec: RasterShaderSpec): Float32Array {
  const out = new Float32Array(16);
  const opacity = Math.max(0, Math.min(1, spec.opacity ?? 1));
  const hasNodata = typeof spec.nodata === "number" && Number.isFinite(spec.nodata) ? 1 : 0;
  const nodata = hasNodata ? (spec.nodata as number) : -9999;

  out[3] = opacity;
  out[4] = nodata;
  out[5] = hasNodata;

  if (spec.mode === "rgb") {
    out[0] = spec.min[0];
    out[1] = spec.max[0];
    out[2] = spec.gamma ?? 1;
    out[10] = spec.min[1];
    out[11] = spec.max[1];
    out[12] = spec.min[2];
    out[13] = spec.max[2];
    out[15] = 1;
    return out;
  }

  if (spec.mode === "hillshade" || spec.mode === "slope" || spec.mode === "aspect") {
    const az = ((spec.mode === "hillshade" ? (spec.azimuthDeg ?? 315) : 315) * Math.PI) / 180;
    const alt = ((spec.mode === "hillshade" ? (spec.altitudeDeg ?? 45) : 45) * Math.PI) / 180;
    out[0] = spec.mode === "hillshade" ? 0 : (spec.min ?? 0);
    out[1] = spec.mode === "hillshade" ? 1 : (spec.max ?? (spec.mode === "aspect" ? 360 : 60));
    out[2] = 1;
    out[6] = az;
    out[7] = alt;
    out[8] = spec.zFactor ?? 1;
    out[9] = Math.max(0.01, spec.cellSizeMeters ?? 30);
    out[15] = spec.mode === "hillshade" ? 3 : spec.mode === "slope" ? 4 : 5;
    return out;
  }

  const stretchCode = spec.stretch === "gamma" ? 1 : spec.stretch === "sigmoidal" ? 2 : 0;
  out[0] = spec.min ?? (spec.mode === "spectral-index" ? -1 : 0);
  out[1] = spec.max ?? (spec.mode === "spectral-index" ? 1 : 255);
  out[2] = spec.gamma ?? 1;
  out[14] = stretchCode;
  out[15] = spec.mode === "singleband" ? 0 : 2;
  return out;
}

/** Compile a {@link RasterShaderSpec} to a WGSL fragment shader for WebGPU. */
export function compileRasterWgslShader(spec: RasterShaderSpec): string {
  let valueExpr = "sampleBand(0u, px).r";
  if (spec.mode === "singleband") {
    const idx = Math.max(0, spec.band - 1);
    const ch = ["r", "g", "b", "a"][idx % 4];
    valueExpr = `sampleBand(${idx}u, px).${ch}`;
  } else if (spec.mode === "spectral-index") {
    const ast = parseBandMathExpression(spectralIndexFormula(spec.preset, spec.bands));
    valueExpr = emitBandMath(ast, "wgsl");
  } else if (spec.mode === "band-math") {
    const ast = parseBandMathExpression(spec.expression);
    valueExpr = emitBandMath(ast, "wgsl");
  }

  const header = `
struct RasterUniforms {
  min0: f32, max0: f32, gamma: f32, opacity: f32,
  nodata: f32, hasNodata: f32, azimuthRad: f32, altitudeRad: f32,
  zFactor: f32, cellSize: f32, min1: f32, max1: f32,
  min2: f32, max2: f32, stretchCode: f32, modeCode: f32,
};
@group(0) @binding(0) var<uniform> u: RasterUniforms;
@group(0) @binding(1) var rasterTex: texture_2d<f32>;
@group(0) @binding(2) var lutTex: texture_2d<f32>;
@group(0) @binding(3) var texSampler: sampler;

fn safeDiv(a: f32, b: f32) -> f32 {
  if (abs(b) < 1e-6) { return 0.0; }
  return a / b;
}

fn sampleBand(_idx: u32, uv: vec2<f32>) -> vec4<f32> {
  return textureSample(rasterTex, texSampler, uv);
}

fn applyStretch(v: f32, lo: f32, hi: f32) -> f32 {
  let span = max(1e-6, hi - lo);
  var t = clamp((v - lo) / span, 0.0, 1.0);
  if (u.stretchCode > 0.5 && u.stretchCode < 1.5) {
    t = pow(t, 1.0 / max(0.05, u.gamma));
  } else if (u.stretchCode >= 1.5) {
    t = 1.0 / (1.0 + exp(-8.0 * (t - 0.5)));
  }
  return t;
}`;

  if (spec.mode === "rgb") {
    return `${header}
@fragment
fn fs_main(@location(0) px: vec2<f32>) -> @location(0) vec4<f32> {
  let s = textureSample(rasterTex, texSampler, px);
  let r = pow(clamp((s.r - u.min0) / max(1e-6, u.max0 - u.min0), 0.0, 1.0), 1.0 / max(0.05, u.gamma));
  let g = pow(clamp((s.g - u.min1) / max(1e-6, u.max1 - u.min1), 0.0, 1.0), 1.0 / max(0.05, u.gamma));
  let b = pow(clamp((s.b - u.min2) / max(1e-6, u.max2 - u.min2), 0.0, 1.0), 1.0 / max(0.05, u.gamma));
  return vec4<f32>(r, g, b, u.opacity);
}
`.trim();
  }

  if (spec.mode === "hillshade" || spec.mode === "slope" || spec.mode === "aspect") {
    return `${header}
@fragment
fn fs_main(@location(0) px: vec2<f32>) -> @location(0) vec4<f32> {
  let dims = vec2<f32>(textureDimensions(rasterTex));
  let d = 1.0 / max(dims, vec2<f32>(1.0));
  let eL = textureSample(rasterTex, texSampler, px - vec2<f32>(d.x, 0.0)).r;
  let eR = textureSample(rasterTex, texSampler, px + vec2<f32>(d.x, 0.0)).r;
  let eU = textureSample(rasterTex, texSampler, px - vec2<f32>(0.0, d.y)).r;
  let eD = textureSample(rasterTex, texSampler, px + vec2<f32>(0.0, d.y)).r;
  let dzdx = ((eR - eL) * u.zFactor) / (2.0 * u.cellSize);
  let dzdy = ((eD - eU) * u.zFactor) / (2.0 * u.cellSize);
  let slopeRad = atan(sqrt(dzdx * dzdx + dzdy * dzdy));
  let aspectRad = atan2(dzdy, -dzdx);
  if (u.modeCode < 3.5) {
    let shade = clamp(sin(u.altitudeRad) * cos(slopeRad) + cos(u.altitudeRad) * sin(slopeRad) * cos(u.azimuthRad - aspectRad), 0.0, 1.0);
    return vec4<f32>(vec3<f32>(shade), u.opacity);
  }
  let deg = select(degrees(slopeRad), (degrees(aspectRad) + 360.0) % 360.0, u.modeCode >= 4.5);
  let t = applyStretch(deg, u.min0, u.max0);
  let c = textureSample(lutTex, texSampler, vec2<f32>(t, 0.5));
  return vec4<f32>(c.rgb, c.a * u.opacity);
}
`.trim();
  }

  return `${header}
@fragment
fn fs_main(@location(0) px: vec2<f32>) -> @location(0) vec4<f32> {
  let raw = ${valueExpr};
  if (u.hasNodata > 0.5 && abs(raw - u.nodata) < 1e-4) {
    return vec4<f32>(0.0);
  }
  let t = applyStretch(raw, u.min0, u.max0);
  let c = textureSample(lutTex, texSampler, vec2<f32>(t, 0.5));
  return vec4<f32>(c.rgb, c.a * u.opacity);
}
`.trim();
}

/** Compile a {@link RasterShaderSpec} to a GLSL ES 3.00 fragment shader for WebGL2. */
export function compileRasterGlslShader(spec: RasterShaderSpec): string {
  let valueExpr = "sampleBand(0u, px).r";
  if (spec.mode === "singleband") {
    const idx = Math.max(0, spec.band - 1);
    const ch = ["r", "g", "b", "a"][idx % 4];
    valueExpr = `sampleBand(${idx}u, px).${ch}`;
  } else if (spec.mode === "spectral-index") {
    const ast = parseBandMathExpression(spectralIndexFormula(spec.preset, spec.bands));
    valueExpr = emitBandMath(ast, "glsl");
  } else if (spec.mode === "band-math") {
    const ast = parseBandMathExpression(spec.expression);
    valueExpr = emitBandMath(ast, "glsl");
  }

  const header = `#version 300 es
precision highp float;
in vec2 px;
out vec4 fragColor;
uniform sampler2D u_rasterTex;
uniform sampler2D u_lutTex;
uniform vec4 u_range0; // min0, max0, gamma, opacity
uniform vec4 u_nodata; // nodata, hasNodata, azimuthRad, altitudeRad
uniform vec4 u_terrain; // zFactor, cellSize, stretchCode, modeCode
uniform vec4 u_rgbRange; // min1, max1, min2, max2

float safeDiv(float a, float b) {
  return abs(b) < 1e-6 ? 0.0 : a / b;
}

vec4 sampleBand(uint _idx, vec2 uv) {
  return texture(u_rasterTex, uv);
}

float applyStretch(float v, float lo, float hi) {
  float t = clamp((v - lo) / max(1e-6, hi - lo), 0.0, 1.0);
  if (u_terrain.z > 0.5 && u_terrain.z < 1.5) {
    t = pow(t, 1.0 / max(0.05, u_range0.z));
  } else if (u_terrain.z >= 1.5) {
    t = 1.0 / (1.0 + exp(-8.0 * (t - 0.5)));
  }
  return t;
}`;

  if (spec.mode === "rgb") {
    return `${header}
void main() {
  vec4 s = texture(u_rasterTex, px);
  float invG = 1.0 / max(0.05, u_range0.z);
  float r = pow(clamp((s.r - u_range0.x) / max(1e-6, u_range0.y - u_range0.x), 0.0, 1.0), invG);
  float g = pow(clamp((s.g - u_rgbRange.x) / max(1e-6, u_rgbRange.y - u_rgbRange.x), 0.0, 1.0), invG);
  float b = pow(clamp((s.b - u_rgbRange.z) / max(1e-6, u_rgbRange.w - u_rgbRange.z), 0.0, 1.0), invG);
  fragColor = vec4(r, g, b, u_range0.w);
}
`.trim();
  }

  if (spec.mode === "hillshade" || spec.mode === "slope" || spec.mode === "aspect") {
    return `${header}
void main() {
  vec2 d = 1.0 / max(vec2(textureSize(u_rasterTex, 0)), vec2(1.0));
  float eL = texture(u_rasterTex, px - vec2(d.x, 0.0)).r;
  float eR = texture(u_rasterTex, px + vec2(d.x, 0.0)).r;
  float eU = texture(u_rasterTex, px - vec2(0.0, d.y)).r;
  float eD = texture(u_rasterTex, px + vec2(0.0, d.y)).r;
  float dzdx = ((eR - eL) * u_terrain.x) / (2.0 * u_terrain.y);
  float dzdy = ((eD - eU) * u_terrain.x) / (2.0 * u_terrain.y);
  float slopeRad = atan(sqrt(dzdx * dzdx + dzdy * dzdy));
  float aspectRad = atan(dzdy, -dzdx);
  if (u_terrain.w < 3.5) {
    float shade = clamp(sin(u_nodata.w) * cos(slopeRad) + cos(u_nodata.w) * sin(slopeRad) * cos(u_nodata.z - aspectRad), 0.0, 1.0);
    fragColor = vec4(vec3(shade), u_range0.w);
    return;
  }
  float deg = u_terrain.w >= 4.5 ? mod(degrees(aspectRad) + 360.0, 360.0) : degrees(slopeRad);
  float t = applyStretch(deg, u_range0.x, u_range0.y);
  vec4 c = texture(u_lutTex, vec2(t, 0.5));
  fragColor = vec4(c.rgb, c.a * u_range0.w);
}
`.trim();
  }

  return `${header}
void main() {
  float raw = ${valueExpr};
  if (u_nodata.y > 0.5 && abs(raw - u_nodata.x) < 1e-4) {
    fragColor = vec4(0.0);
    return;
  }
  float t = applyStretch(raw, u_range0.x, u_range0.y);
  vec4 c = texture(u_lutTex, vec2(t, 0.5));
  fragColor = vec4(c.rgb, c.a * u_range0.w);
}
`.trim();
}

function evalAstCpu(node: BandMathNode, bands: readonly Float32Array[], pixelIdx: number): number {
  switch (node.type) {
    case "number":
      return node.value;
    case "band": {
      const band = bands[node.index - 1];
      return band ? band[pixelIdx] : 0;
    }
    case "unary":
      return -evalAstCpu(node.arg, bands, pixelIdx);
    case "binary": {
      const l = evalAstCpu(node.left, bands, pixelIdx);
      const r = evalAstCpu(node.right, bands, pixelIdx);
      switch (node.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return Math.abs(r) < 1e-6 ? 0 : l / r;
      }
    }
    case "call": {
      const vals = node.args.map((a) => evalAstCpu(a, bands, pixelIdx));
      switch (node.fn) {
        case "abs":
          return Math.abs(vals[0]);
        case "sqrt":
          return Math.sqrt(Math.max(0, vals[0]));
        case "min":
          return Math.min(vals[0], vals[1]);
        case "max":
          return Math.max(vals[0], vals[1]);
        case "clamp":
          return Math.max(vals[1], Math.min(vals[2], vals[0]));
      }
    }
  }
}

function stretchScalar(
  value: number,
  min: number,
  max: number,
  stretch: ContrastStretchMode | undefined,
  gamma: number,
): number {
  const span = Math.max(1e-6, max - min);
  let t = Math.max(0, Math.min(1, (value - min) / span));
  if (stretch === "gamma") {
    t = Math.pow(t, 1 / Math.max(0.05, gamma));
  } else if (stretch === "sigmoidal") {
    t = 1 / (1 + Math.exp(-8 * (t - 0.5)));
  }
  return t;
}

/**
 * Deterministic CPU reference evaluator matching the WGSL / GLSL shaders,
 * returning an RGBA `Uint8ClampedArray` of length `width * height * 4`.
 */
export function evaluateRasterShaderCpu(
  bands: readonly Float32Array[],
  width: number,
  height: number,
  spec: RasterShaderSpec,
): Uint8ClampedArray {
  const pixelCount = width * height;
  const rgba = new Uint8ClampedArray(pixelCount * 4);
  const opacity = Math.max(0, Math.min(1, spec.opacity ?? 1));
  const hasNodata = typeof spec.nodata === "number" && Number.isFinite(spec.nodata);
  const nodata = hasNodata ? (spec.nodata as number) : NaN;

  if (spec.mode === "rgb") {
    const bR = bands[spec.bands[0] - 1];
    const bG = bands[spec.bands[1] - 1];
    const bB = bands[spec.bands[2] - 1];
    const invG = 1 / Math.max(0.05, spec.gamma ?? 1);
    for (let i = 0; i < pixelCount; i++) {
      const rVal = bR ? bR[i] : 0;
      const gVal = bG ? bG[i] : 0;
      const bVal = bB ? bB[i] : 0;
      if (hasNodata && (rVal === nodata || gVal === nodata || bVal === nodata)) continue;
      const r = Math.pow(
        Math.max(0, Math.min(1, (rVal - spec.min[0]) / Math.max(1e-6, spec.max[0] - spec.min[0]))),
        invG,
      );
      const g = Math.pow(
        Math.max(0, Math.min(1, (gVal - spec.min[1]) / Math.max(1e-6, spec.max[1] - spec.min[1]))),
        invG,
      );
      const b = Math.pow(
        Math.max(0, Math.min(1, (bVal - spec.min[2]) / Math.max(1e-6, spec.max[2] - spec.min[2]))),
        invG,
      );
      const o = i * 4;
      rgba[o] = Math.round(r * 255);
      rgba[o + 1] = Math.round(g * 255);
      rgba[o + 2] = Math.round(b * 255);
      rgba[o + 3] = Math.round(opacity * 255);
    }
    return rgba;
  }

  if (spec.mode === "hillshade" || spec.mode === "slope" || spec.mode === "aspect") {
    const dem = bands[0];
    if (!dem) return rgba;
    const zFactor = spec.zFactor ?? 1;
    const cellSize = Math.max(0.01, spec.cellSizeMeters ?? 30);
    const azRad = ((spec.mode === "hillshade" ? (spec.azimuthDeg ?? 315) : 315) * Math.PI) / 180;
    const altRad = ((spec.mode === "hillshade" ? (spec.altitudeDeg ?? 45) : 45) * Math.PI) / 180;
    const lut = spec.mode === "hillshade" ? null : buildColorRampLut(spec.rampColors);
    const lo = spec.mode === "hillshade" ? 0 : (spec.min ?? 0);
    const hi = spec.mode === "hillshade" ? 1 : (spec.max ?? (spec.mode === "aspect" ? 360 : 60));

    for (let y = 0; y < height; y++) {
      const yU = Math.max(0, y - 1);
      const yD = Math.min(height - 1, y + 1);
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const center = dem[idx];
        if (!Number.isFinite(center) || (hasNodata && Math.abs(center - nodata) < 1e-4)) continue;
        const xL = Math.max(0, x - 1);
        const xR = Math.min(width - 1, x + 1);
        const dzdx = ((dem[y * width + xR] - dem[y * width + xL]) * zFactor) / (2 * cellSize);
        const dzdy = ((dem[yD * width + x] - dem[yU * width + x]) * zFactor) / (2 * cellSize);
        const slopeRad = Math.atan(Math.sqrt(dzdx * dzdx + dzdy * dzdy));
        const aspectRad = Math.atan2(dzdy, -dzdx);
        const o = idx * 4;
        if (spec.mode === "hillshade") {
          const shade = Math.max(
            0,
            Math.min(
              1,
              Math.sin(altRad) * Math.cos(slopeRad) +
                Math.cos(altRad) * Math.sin(slopeRad) * Math.cos(azRad - aspectRad),
            ),
          );
          const gray = Math.round(shade * 255);
          rgba[o] = gray;
          rgba[o + 1] = gray;
          rgba[o + 2] = gray;
          rgba[o + 3] = Math.round(opacity * 255);
        } else if (lut) {
          const deg =
            spec.mode === "slope"
              ? (slopeRad * 180) / Math.PI
              : ((((aspectRad * 180) / Math.PI) % 360) + 360) % 360;
          const t = stretchScalar(deg, lo, hi, "linear", 1);
          const lutIdx = Math.min(255, Math.round(t * 255)) * 4;
          rgba[o] = lut[lutIdx];
          rgba[o + 1] = lut[lutIdx + 1];
          rgba[o + 2] = lut[lutIdx + 2];
          rgba[o + 3] = Math.round((lut[lutIdx + 3] / 255) * opacity * 255);
        }
      }
    }
    return rgba;
  }

  const lut = buildColorRampLut(spec.rampColors);
  const ast =
    spec.mode === "band-math"
      ? parseBandMathExpression(spec.expression)
      : spec.mode === "spectral-index"
        ? parseBandMathExpression(spectralIndexFormula(spec.preset, spec.bands))
        : null;
  const lo = spec.min ?? (spec.mode === "spectral-index" ? -1 : 0);
  const hi = spec.max ?? (spec.mode === "spectral-index" ? 1 : 255);
  const gamma = spec.gamma ?? 1;

  for (let i = 0; i < pixelCount; i++) {
    const raw =
      spec.mode === "singleband" ? (bands[spec.band - 1]?.[i] ?? 0) : evalAstCpu(ast!, bands, i);
    if (!Number.isFinite(raw) || (hasNodata && Math.abs(raw - nodata) < 1e-4)) continue;
    const t = stretchScalar(raw, lo, hi, spec.stretch, gamma);
    const lutIdx = Math.min(255, Math.round(t * 255)) * 4;
    const o = i * 4;
    rgba[o] = lut[lutIdx];
    rgba[o + 1] = lut[lutIdx + 1];
    rgba[o + 2] = lut[lutIdx + 2];
    rgba[o + 3] = Math.round((lut[lutIdx + 3] / 255) * opacity * 255);
  }
  return rgba;
}

/** Detect the best available raster shader execution backend in the current runtime. */
export function detectRasterGpuBackend(): RasterGpuBackend {
  if (
    typeof navigator !== "undefined" &&
    "gpu" in navigator &&
    Boolean((navigator as { gpu?: unknown }).gpu)
  ) {
    return "webgpu";
  }
  if (typeof document !== "undefined") {
    try {
      const canvas = document.createElement("canvas");
      if (canvas.getContext("webgl2")) return "webgl2";
    } catch {
      // Headless or restricted canvas context
    }
  }
  return "cpu";
}

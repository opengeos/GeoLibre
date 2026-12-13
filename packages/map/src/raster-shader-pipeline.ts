/**
 * WebGPU / WebGL2 real-time raster shader pipeline.
 *
 * Compiles raster rendering specs (spectral indices, safe band-math expressions,
 * DEM hillshade/slope/aspect, and multi-band contrast stretches) into:
 *   1. Valid WGSL fragment shaders (`compileRasterWgslShader`) for WebGPU using
 *      a 2D texture array (`texture_2d_array<f32>`, 4 bands per slice, up to 16 bands)
 *      and explicit-LOD `textureSampleLevel` calls so all control flow is WGSL-valid.
 *   2. Valid GLSL ES 3.00 fragment shaders (`compileRasterGlslShader`) for WebGL2
 *      using `sampler2DArray` with uniform vec4 bindings matching the exact layout of
 *      {@link packRasterShaderUniforms}.
 *   3. Tightly packed 16-float uniform buffers (`packRasterShaderUniforms`) and
 *      256-entry RGBA color-ramp lookup textures (`buildColorRampLut`).
 *   4. A deterministic CPU reference evaluator (`evaluateRasterShaderCpu`) matching
 *      the GPU shaders (including source-band NoData masking, neighbor NoData fallback,
 *      clamped `sqrt` domain, and LUT texel alignment).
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
const NODATA_EPSILON = 1e-4;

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
    throw new Error("Unexpected token in band math expression");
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

function collectReferencedBands(node: BandMathNode, out = new Set<number>()): Set<number> {
  switch (node.type) {
    case "band":
      out.add(node.index);
      break;
    case "unary":
      collectReferencedBands(node.arg, out);
      break;
    case "binary":
      collectReferencedBands(node.left, out);
      collectReferencedBands(node.right, out);
      break;
    case "call":
      for (const arg of node.args) collectReferencedBands(arg, out);
      break;
    case "number":
      break;
  }
  return out;
}

function formatFloatLiteral(value: number, target: "wgsl" | "glsl"): string {
  const raw = String(value);
  const literal = /[eE.]/.test(raw) ? raw : `${raw}.0`;
  return target === "wgsl" ? `f32(${literal})` : literal;
}

function assertValidBandIndex(bandOneBased: number): number {
  if (!Number.isInteger(bandOneBased) || bandOneBased < 1 || bandOneBased > MAX_BAND_INDEX) {
    throw new Error(
      `Band index ${String(bandOneBased)} out of range (allowed integers 1..${MAX_BAND_INDEX})`,
    );
  }
  return bandOneBased;
}

function emitBandRead(bandOneBased: number, target: "wgsl" | "glsl"): string {
  const zeroIdx = assertValidBandIndex(bandOneBased) - 1;
  const slice = Math.floor(zeroIdx / 4);
  const ch = ["r", "g", "b", "a"][zeroIdx % 4];
  return target === "wgsl"
    ? `sampleBandSlice(${slice}i, px).${ch}`
    : `sampleBandSlice(${slice}, px).${ch}`;
}

function emitBandMath(node: BandMathNode, target: "wgsl" | "glsl"): string {
  switch (node.type) {
    case "number":
      return formatFloatLiteral(node.value, target);
    case "band":
      return emitBandRead(node.index, target);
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
      if (node.fn === "sqrt") {
        const arg = emitBandMath(node.args[0], target);
        return `sqrt(max(0.0, ${arg}))`;
      }
      const args = node.args.map((a) => emitBandMath(a, target)).join(", ");
      return `${node.fn}(${args})`;
    }
  }
}

/**
 * Build a 256-entry RGBA color ramp LUT (`Uint8Array(1024)`).
 *
 * Accepts hex (`#rgb`, `#rrggbb`, `#rrggbbaa`) and `rgb()`/`rgba()` CSS color
 * stop strings (named CSS colors are not parsed). Falls back to a 3-stop
 * slate-sky-white ramp when fewer than two stops are given.
 */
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
 * Pack shader uniforms into four 16-byte-aligned `vec4<f32>` groups (`Float32Array(16)`):
 *   - `[0..3]`   `u_range0`:   `[min0, max0, gamma, opacity]`
 *   - `[4..7]`   `u_nodata`:   `[nodata, hasNodata, azimuthRad, altitudeRad]`
 *   - `[8..11]`  `u_terrain`:  `[zFactor, cellSize, stretchCode, modeCode]`
 *   - `[12..15]` `u_rgbRange`: `[min1, max1, min2, max2]`
 *
 * Both WGSL (`RasterUniforms`) and GLSL ES 3.00 (`u_range0`..`u_rgbRange`) read
 * these exact 16 float slots in order.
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
    out[11] = 1; // modeCode = rgb
    out[12] = spec.min[1];
    out[13] = spec.max[1];
    out[14] = spec.min[2];
    out[15] = spec.max[2];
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
    out[10] = 0; // linear stretch
    out[11] = spec.mode === "hillshade" ? 3 : spec.mode === "slope" ? 4 : 5;
    return out;
  }

  const stretchCode = spec.stretch === "gamma" ? 1 : spec.stretch === "sigmoidal" ? 2 : 0;
  out[0] = spec.min ?? (spec.mode === "spectral-index" ? -1 : 0);
  out[1] = spec.max ?? (spec.mode === "spectral-index" ? 1 : 255);
  out[2] = spec.gamma ?? 1;
  out[10] = stretchCode;
  out[11] = spec.mode === "singleband" ? 0 : 2;
  return out;
}

/** Compile a {@link RasterShaderSpec} to a WGSL fragment shader for WebGPU. */
export function compileRasterWgslShader(spec: RasterShaderSpec): string {
  let valueExpr = emitBandRead(1, "wgsl");
  let referencedBands: number[] = [1];

  if (spec.mode === "singleband") {
    valueExpr = emitBandRead(spec.band, "wgsl");
    referencedBands = [spec.band];
  } else if (spec.mode === "spectral-index") {
    const ast = parseBandMathExpression(spectralIndexFormula(spec.preset, spec.bands));
    valueExpr = emitBandMath(ast, "wgsl");
    referencedBands = [...collectReferencedBands(ast)];
  } else if (spec.mode === "band-math") {
    const ast = parseBandMathExpression(spec.expression);
    valueExpr = emitBandMath(ast, "wgsl");
    referencedBands = [...collectReferencedBands(ast)];
  }

  const header = `
struct RasterUniforms {
  min0: f32, max0: f32, gamma: f32, opacity: f32,
  nodata: f32, hasNodata: f32, azimuthRad: f32, altitudeRad: f32,
  zFactor: f32, cellSize: f32, stretchCode: f32, modeCode: f32,
  min1: f32, max1: f32, min2: f32, max2: f32,
};
@group(0) @binding(0) var<uniform> u: RasterUniforms;
@group(0) @binding(1) var rasterTex: texture_2d_array<f32>;
@group(0) @binding(2) var lutTex: texture_2d<f32>;
@group(0) @binding(3) var texSampler: sampler;

fn safeDiv(a: f32, b: f32) -> f32 {
  if (abs(b) < 1e-6) { return 0.0; }
  return a / b;
}

fn isNonFinite(v: f32) -> bool {
  return (bitcast<u32>(v) & 0x7f800000u) == 0x7f800000u;
}

fn isNoData(v: f32) -> bool {
  return isNonFinite(v) || (u.hasNodata > 0.5 && abs(v - u.nodata) < ${NODATA_EPSILON});
}

fn sampleBandSlice(sliceIdx: i32, uv: vec2<f32>) -> vec4<f32> {
  let dims = vec2<i32>(textureDimensions(rasterTex));
  let maxCoord = max(dims - vec2<i32>(1), vec2<i32>(0));
  let coord = clamp(vec2<i32>(floor(uv * vec2<f32>(dims))), vec2<i32>(0), maxCoord);
  return textureLoad(rasterTex, coord, sliceIdx, 0);
}

fn sampleLut(t: f32) -> vec4<f32> {
  let uCoord = (clamp(t, 0.0, 1.0) * 255.0 + 0.5) / 256.0;
  return textureSampleLevel(lutTex, texSampler, vec2<f32>(uCoord, 0.5), 0.0);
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
    const rRead = emitBandRead(spec.bands[0], "wgsl");
    const gRead = emitBandRead(spec.bands[1], "wgsl");
    const bRead = emitBandRead(spec.bands[2], "wgsl");
    return `${header}
@fragment
fn fs_main(@location(0) px: vec2<f32>) -> @location(0) vec4<f32> {
  let sr = ${rRead};
  let sg = ${gRead};
  let sb = ${bRead};
  if (isNoData(sr) || isNoData(sg) || isNoData(sb)) {
    return vec4<f32>(0.0);
  }
  let invG = 1.0 / max(0.05, u.gamma);
  let r = pow(clamp((sr - u.min0) / max(1e-6, u.max0 - u.min0), 0.0, 1.0), invG);
  let g = pow(clamp((sg - u.min1) / max(1e-6, u.max1 - u.min1), 0.0, 1.0), invG);
  let b = pow(clamp((sb - u.min2) / max(1e-6, u.max2 - u.min2), 0.0, 1.0), invG);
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
  let eC = sampleBandSlice(0i, px).r;
  let rawL = sampleBandSlice(0i, px - vec2<f32>(d.x, 0.0)).r;
  let rawR = sampleBandSlice(0i, px + vec2<f32>(d.x, 0.0)).r;
  let rawU = sampleBandSlice(0i, px - vec2<f32>(0.0, d.y)).r;
  let rawD = sampleBandSlice(0i, px + vec2<f32>(0.0, d.y)).r;
  if (isNoData(eC)) {
    return vec4<f32>(0.0);
  }
  let eL = select(rawL, eC, isNoData(rawL));
  let eR = select(rawR, eC, isNoData(rawR));
  let eU = select(rawU, eC, isNoData(rawU));
  let eD = select(rawD, eC, isNoData(rawD));
  let dzdx = ((eR - eL) * u.zFactor) / (2.0 * u.cellSize);
  let dzdy = ((eD - eU) * u.zFactor) / (2.0 * u.cellSize);
  let slopeRad = atan(sqrt(dzdx * dzdx + dzdy * dzdy));
  let aspectRad = atan2(-dzdx, dzdy);
  if (u.modeCode < 3.5) {
    let shade = clamp(sin(u.altitudeRad) * cos(slopeRad) + cos(u.altitudeRad) * sin(slopeRad) * cos(u.azimuthRad - aspectRad), 0.0, 1.0);
    return vec4<f32>(vec3<f32>(shade), u.opacity);
  }
  let deg = select(degrees(slopeRad), (degrees(aspectRad) + 360.0) % 360.0, u.modeCode >= 4.5);
  let t = applyStretch(deg, u.min0, u.max0);
  let c = sampleLut(t);
  return vec4<f32>(c.rgb, c.a * u.opacity);
}
`.trim();
  }

  const sourceNoDataChecks =
    referencedBands.length > 0
      ? referencedBands.map((b) => `isNoData(${emitBandRead(b, "wgsl")})`).join(" || ")
      : "false";
  const rawMaskCheck = spec.mode === "singleband" ? "isNoData(raw)" : "isNonFinite(raw)";

  return `${header}
@fragment
fn fs_main(@location(0) px: vec2<f32>) -> @location(0) vec4<f32> {
  let raw = ${valueExpr};
  let masked = (${sourceNoDataChecks}) || ${rawMaskCheck};
  let t = applyStretch(raw, u.min0, u.max0);
  let c = sampleLut(t);
  return select(vec4<f32>(c.rgb, c.a * u.opacity), vec4<f32>(0.0), masked);
}
`.trim();
}

/** Compile a {@link RasterShaderSpec} to a GLSL ES 3.00 fragment shader for WebGL2. */
export function compileRasterGlslShader(spec: RasterShaderSpec): string {
  let valueExpr = emitBandRead(1, "glsl");
  let referencedBands: number[] = [1];

  if (spec.mode === "singleband") {
    valueExpr = emitBandRead(spec.band, "glsl");
    referencedBands = [spec.band];
  } else if (spec.mode === "spectral-index") {
    const ast = parseBandMathExpression(spectralIndexFormula(spec.preset, spec.bands));
    valueExpr = emitBandMath(ast, "glsl");
    referencedBands = [...collectReferencedBands(ast)];
  } else if (spec.mode === "band-math") {
    const ast = parseBandMathExpression(spec.expression);
    valueExpr = emitBandMath(ast, "glsl");
    referencedBands = [...collectReferencedBands(ast)];
  }

  const header = `#version 300 es
precision highp float;
precision highp sampler2DArray;
in vec2 px;
out vec4 fragColor;
uniform sampler2DArray u_rasterTex;
uniform sampler2D u_lutTex;
uniform vec4 u_range0; // [0..3]: min0, max0, gamma, opacity
uniform vec4 u_nodata; // [4..7]: nodata, hasNodata, azimuthRad, altitudeRad
uniform vec4 u_terrain; // [8..11]: zFactor, cellSize, stretchCode, modeCode
uniform vec4 u_rgbRange; // [12..15]: min1, max1, min2, max2

float safeDiv(float a, float b) {
  return abs(b) < 1e-6 ? 0.0 : a / b;
}

bool isNonFinite(float v) {
  return isnan(v) || isinf(v);
}

bool isNoData(float v) {
  return isNonFinite(v) || (u_nodata.y > 0.5 && abs(v - u_nodata.x) < ${NODATA_EPSILON});
}

vec4 sampleBandSlice(int sliceIdx, vec2 uv) {
  return textureLod(u_rasterTex, vec3(uv, float(sliceIdx)), 0.0);
}

vec4 sampleLut(float t) {
  float uCoord = (clamp(t, 0.0, 1.0) * 255.0 + 0.5) / 256.0;
  return textureLod(u_lutTex, vec2(uCoord, 0.5), 0.0);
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
    const rRead = emitBandRead(spec.bands[0], "glsl");
    const gRead = emitBandRead(spec.bands[1], "glsl");
    const bRead = emitBandRead(spec.bands[2], "glsl");
    return `${header}
void main() {
  float sr = ${rRead};
  float sg = ${gRead};
  float sb = ${bRead};
  if (isNoData(sr) || isNoData(sg) || isNoData(sb)) {
    fragColor = vec4(0.0);
    return;
  }
  float invG = 1.0 / max(0.05, u_range0.z);
  float r = pow(clamp((sr - u_range0.x) / max(1e-6, u_range0.y - u_range0.x), 0.0, 1.0), invG);
  float g = pow(clamp((sg - u_rgbRange.x) / max(1e-6, u_rgbRange.y - u_rgbRange.x), 0.0, 1.0), invG);
  float b = pow(clamp((sb - u_rgbRange.z) / max(1e-6, u_rgbRange.w - u_rgbRange.z), 0.0, 1.0), invG);
  fragColor = vec4(r, g, b, u_range0.w);
}
`.trim();
  }

  if (spec.mode === "hillshade" || spec.mode === "slope" || spec.mode === "aspect") {
    return `${header}
void main() {
  vec2 d = 1.0 / max(vec2(textureSize(u_rasterTex, 0).xy), vec2(1.0));
  float eC = sampleBandSlice(0, px).r;
  if (isNoData(eC)) {
    fragColor = vec4(0.0);
    return;
  }
  float rawL = sampleBandSlice(0, px - vec2(d.x, 0.0)).r;
  float rawR = sampleBandSlice(0, px + vec2(d.x, 0.0)).r;
  float rawU = sampleBandSlice(0, px - vec2(0.0, d.y)).r;
  float rawD = sampleBandSlice(0, px + vec2(0.0, d.y)).r;
  float eL = isNoData(rawL) ? eC : rawL;
  float eR = isNoData(rawR) ? eC : rawR;
  float eU = isNoData(rawU) ? eC : rawU;
  float eD = isNoData(rawD) ? eC : rawD;
  float dzdx = ((eR - eL) * u_terrain.x) / (2.0 * u_terrain.y);
  float dzdy = ((eD - eU) * u_terrain.x) / (2.0 * u_terrain.y);
  float slopeRad = atan(sqrt(dzdx * dzdx + dzdy * dzdy));
  float aspectRad = atan(-dzdx, dzdy);
  if (u_terrain.w < 3.5) {
    float shade = clamp(sin(u_nodata.w) * cos(slopeRad) + cos(u_nodata.w) * sin(slopeRad) * cos(u_nodata.z - aspectRad), 0.0, 1.0);
    fragColor = vec4(vec3(shade), u_range0.w);
    return;
  }
  float deg = u_terrain.w >= 4.5 ? mod(degrees(aspectRad) + 360.0, 360.0) : degrees(slopeRad);
  float t = applyStretch(deg, u_range0.x, u_range0.y);
  vec4 c = sampleLut(t);
  fragColor = vec4(c.rgb, c.a * u_range0.w);
}
`.trim();
  }

  const sourceNoDataChecks =
    referencedBands.length > 0
      ? referencedBands.map((b) => `isNoData(${emitBandRead(b, "glsl")})`).join(" || ")
      : "false";
  const rawMaskCheck = spec.mode === "singleband" ? "isNoData(raw)" : "isNonFinite(raw)";

  return `${header}
void main() {
  float raw = ${valueExpr};
  if (${sourceNoDataChecks} || ${rawMaskCheck}) {
    fragColor = vec4(0.0);
    return;
  }
  float t = applyStretch(raw, u_range0.x, u_range0.y);
  vec4 c = sampleLut(t);
  fragColor = vec4(c.rgb, c.a * u_range0.w);
}
`.trim();
}

function isCpuNoData(value: number, hasNodata: boolean, nodata: number): boolean {
  return !Number.isFinite(value) || (hasNodata && Math.abs(value - nodata) < NODATA_EPSILON);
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
    const rIdx = assertValidBandIndex(spec.bands[0]) - 1;
    const gIdx = assertValidBandIndex(spec.bands[1]) - 1;
    const bIdx = assertValidBandIndex(spec.bands[2]) - 1;
    const bR = bands[rIdx];
    const bG = bands[gIdx];
    const bB = bands[bIdx];
    const invG = 1 / Math.max(0.05, spec.gamma ?? 1);
    for (let i = 0; i < pixelCount; i++) {
      const rVal = bR ? bR[i] : 0;
      const gVal = bG ? bG[i] : 0;
      const bVal = bB ? bB[i] : 0;
      if (
        isCpuNoData(rVal, hasNodata, nodata) ||
        isCpuNoData(gVal, hasNodata, nodata) ||
        isCpuNoData(bVal, hasNodata, nodata)
      ) {
        continue;
      }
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

    const safeNeighbor = (val: number, fallback: number): number =>
      isCpuNoData(val, hasNodata, nodata) ? fallback : val;

    for (let y = 0; y < height; y++) {
      const yU = Math.max(0, y - 1);
      const yD = Math.min(height - 1, y + 1);
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const center = dem[idx];
        if (isCpuNoData(center, hasNodata, nodata)) continue;
        const xL = Math.max(0, x - 1);
        const xR = Math.min(width - 1, x + 1);
        const eL = safeNeighbor(dem[y * width + xL], center);
        const eR = safeNeighbor(dem[y * width + xR], center);
        const eU = safeNeighbor(dem[yU * width + x], center);
        const eD = safeNeighbor(dem[yD * width + x], center);
        const dzdx = ((eR - eL) * zFactor) / (2 * cellSize);
        const dzdy = ((eD - eU) * zFactor) / (2 * cellSize);
        const slopeRad = Math.atan(Math.sqrt(dzdx * dzdx + dzdy * dzdy));
        const aspectRad = Math.atan2(-dzdx, dzdy);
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
  const sourceBands =
    spec.mode === "singleband"
      ? [assertValidBandIndex(spec.band)]
      : [...collectReferencedBands(ast!)];
  const lo = spec.min ?? (spec.mode === "spectral-index" ? -1 : 0);
  const hi = spec.max ?? (spec.mode === "spectral-index" ? 1 : 255);
  const gamma = spec.gamma ?? 1;

  for (let i = 0; i < pixelCount; i++) {
    let sourceMasked = false;
    for (const bandOneBased of sourceBands) {
      const sample = bands[bandOneBased - 1]?.[i] ?? 0;
      if (isCpuNoData(sample, hasNodata, nodata)) {
        sourceMasked = true;
        break;
      }
    }
    if (sourceMasked) continue;

    const raw =
      spec.mode === "singleband" ? (bands[spec.band - 1]?.[i] ?? 0) : evalAstCpu(ast!, bands, i);
    const rawMasked =
      spec.mode === "singleband" ? isCpuNoData(raw, hasNodata, nodata) : !Number.isFinite(raw);
    if (rawMasked) continue;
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

function hasWebGl2Context(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2"));
  } catch {
    return false;
  }
}

/**
 * Synchronously detect the best exposed raster shader API (`webgpu` if
 * `navigator.gpu` is exposed, else `webgl2`, else `cpu`). Use
 * {@link detectRasterGpuBackendAsync} when you need to confirm a usable WebGPU
 * adapter via `navigator.gpu.requestAdapter()`.
 */
export function detectRasterGpuBackend(): RasterGpuBackend {
  if (
    typeof navigator !== "undefined" &&
    "gpu" in navigator &&
    Boolean((navigator as { gpu?: unknown }).gpu)
  ) {
    return "webgpu";
  }
  if (hasWebGl2Context()) return "webgl2";
  return "cpu";
}

/**
 * Asynchronously probe for a usable raster shader backend, falling back from
 * WebGPU to WebGL2 or CPU when `requestAdapter()` resolves to `null` or throws.
 */
export async function detectRasterGpuBackendAsync(): Promise<RasterGpuBackend> {
  if (typeof navigator !== "undefined" && "gpu" in navigator) {
    const gpu = (navigator as { gpu?: { requestAdapter?: () => Promise<unknown> } }).gpu;
    if (typeof gpu?.requestAdapter === "function") {
      try {
        const adapter = await gpu.requestAdapter();
        if (adapter) return "webgpu";
      } catch {
        // Fall through to WebGL2 / CPU when WebGPU adapter acquisition fails.
      }
    }
  }
  if (hasWebGl2Context()) return "webgl2";
  return "cpu";
}

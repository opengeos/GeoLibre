/**
 * Advanced cartographic renderers for GeoLibre:
 *   1. Bivariate choropleths (3x3 and 4x4 2D color matrices + SVG legend)
 *   2. Value-by-alpha opacity modulation
 *   3. Multi-layer symbol stacks (casing, outer glow, hatch overlays)
 *   4. Curved Origin-Destination (OD) flow arcs
 */

import type { Feature, FeatureCollection, Geometry, LineString, Position } from "geojson";

/** Supported grid dimensions for bivariate choropleth matrices. */
export type BivariateGridSize = 3 | 4;

/** Classification scheme for splitting each bivariate axis into classes. */
export type BivariateClassificationMethod = "quantile" | "equal-interval";

/** Curated bivariate palette identifiers. */
export type BivariatePaletteId =
  | "stevens-pink-blue"
  | "joshua-purple-teal"
  | "brown-blue"
  | "viridian-gold";

/**
 * 3x3 bivariate matrices ordered bottom-to-top (`row = 0` is low Y, `row = 2` is high Y)
 * and left-to-right (`col = 0` is low X, `col = 2` is high X).
 */
export const BIVARIATE_PALETTES_3X3: Readonly<
  Record<BivariatePaletteId, readonly (readonly [string, string, string])[]>
> = {
  "stevens-pink-blue": [
    ["#e8e8e8", "#ace4e4", "#5ac8c8"],
    ["#dfb0d6", "#a5add3", "#5698b9"],
    ["#be64ac", "#8c62aa", "#3b4994"],
  ],
  "joshua-purple-teal": [
    ["#f3f3f3", "#b4d3e1", "#509dc2"],
    ["#f3e6b3", "#b3b3b3", "#376387"],
    ["#f3b300", "#b36600", "#000000"],
  ],
  "brown-blue": [
    ["#e8e8e8", "#b5c0da", "#6c83b5"],
    ["#b8d6be", "#90b2b3", "#567994"],
    ["#73ae80", "#5a9178", "#2a5a5b"],
  ],
  "viridian-gold": [
    ["#f2f2f2", "#c8e0c5", "#4c9b6b"],
    ["#f0d599", "#b3b689", "#3b7660"],
    ["#e09f3e", "#9e6b2e", "#264653"],
  ],
};

/** 4x4 high-resolution bivariate color matrix (low-to-high Y rows, low-to-high X cols). */
export const BIVARIATE_PALETTE_4X4: readonly (readonly [string, string, string, string])[] = [
  ["#e8e8e8", "#c8e4e6", "#87c9d2", "#3ca2b8"],
  ["#e3c4dc", "#bcc0d8", "#7da3c4", "#367ca9"],
  ["#d28bc4", "#a985be", "#6d6da8", "#2f538f"],
  ["#ad4e9f", "#8a4696", "#583482", "#242264"],
];

/** Bivariate choropleth configuration. */
export interface BivariateChoroplethSpec {
  readonly xField: string;
  readonly yField: string;
  readonly gridSize?: BivariateGridSize;
  readonly method?: BivariateClassificationMethod;
  readonly palette?: BivariatePaletteId;
  readonly xLabel?: string;
  readonly yLabel?: string;
  readonly missingColor?: string;
}

/** Classification result for one feature in a bivariate choropleth. */
export interface BivariateFeatureClass {
  readonly index: number;
  readonly row: number;
  readonly col: number;
  readonly color: string;
  readonly valid: boolean;
}

/** Complete bivariate choropleth output including breaks, colors, and MapLibre expression. */
export interface BivariateChoroplethResult {
  readonly gridSize: BivariateGridSize;
  readonly xBreaks: readonly number[];
  readonly yBreaks: readonly number[];
  readonly matrix: readonly (readonly string[])[];
  readonly features: readonly BivariateFeatureClass[];
  readonly colorExpression: unknown[];
}

function toStrictFinite(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (raw === null || raw === undefined || typeof raw === "boolean") return null;
  if (typeof raw === "string") {
    if (raw.trim() === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function computeAxisBreaks(
  values: readonly number[],
  bins: number,
  method: BivariateClassificationMethod,
): number[] {
  if (values.length === 0) {
    return Array.from({ length: bins - 1 }, (_, i) => (i + 1) / bins);
  }
  const sorted = [...values].sort((a, b) => a - b);
  const min = sorted[0];
  const max = sorted[sorted.length - 1];
  if (min === max) {
    return Array.from({ length: bins - 1 }, () => min);
  }
  const breaks: number[] = [];
  if (method === "equal-interval") {
    const step = (max - min) / bins;
    for (let i = 1; i < bins; i++) breaks.push(min + step * i);
    return breaks;
  }
  for (let i = 1; i < bins; i++) {
    const pos = (i / bins) * (sorted.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(sorted.length - 1, Math.ceil(pos));
    const frac = pos - lo;
    breaks.push(sorted[lo] + (sorted[hi] - sorted[lo]) * frac);
  }
  return breaks;
}

function classifyValue(value: number, breaks: readonly number[]): number {
  for (let i = 0; i < breaks.length; i++) {
    if (value <= breaks[i]) return i;
  }
  return breaks.length;
}

/**
 * Classify a feature array into a 3x3 or 4x4 bivariate choropleth and build a
 * MapLibre GL `case` fill-color expression ready for style compilation.
 */
export function classifyBivariateFeatures(
  features: ReadonlyArray<Feature<Geometry | null>>,
  spec: BivariateChoroplethSpec,
): BivariateChoroplethResult {
  const gridSize: BivariateGridSize = spec.gridSize ?? 3;
  const method: BivariateClassificationMethod = spec.method ?? "quantile";
  const missingColor = spec.missingColor ?? "#cbd5e1";
  const matrix: readonly (readonly string[])[] =
    gridSize === 4
      ? BIVARIATE_PALETTE_4X4
      : BIVARIATE_PALETTES_3X3[spec.palette ?? "stevens-pink-blue"];

  const xValues: number[] = [];
  const yValues: number[] = [];
  for (const f of features) {
    const x = toStrictFinite(f.properties?.[spec.xField]);
    const y = toStrictFinite(f.properties?.[spec.yField]);
    if (x !== null) xValues.push(x);
    if (y !== null) yValues.push(y);
  }

  const xBreaks = computeAxisBreaks(xValues, gridSize, method);
  const yBreaks = computeAxisBreaks(yValues, gridSize, method);

  const classified: BivariateFeatureClass[] = features.map((f, index) => {
    const x = toStrictFinite(f.properties?.[spec.xField]);
    const y = toStrictFinite(f.properties?.[spec.yField]);
    if (x === null || y === null) {
      return { index, row: -1, col: -1, color: missingColor, valid: false };
    }
    const col = classifyValue(x, xBreaks);
    const row = classifyValue(y, yBreaks);
    return { index, row, col, color: matrix[row][col], valid: true };
  });

  // Build MapLibre GL `case` expression matching toStrictFinite (accepting finite
  // numbers and finite numeric strings while sending null, "", whitespace-only strings,
  // non-numeric/non-finite strings, and booleans to missingColor).
  const rawX = ["get", spec.xField];
  const rawY = ["get", spec.yField];
  const hasDigitExpr = (raw: unknown[]) => [
    "any",
    ...["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => ["in", d, raw]),
  ];
  const xValid = [
    "any",
    ["all", ["==", ["typeof", rawX], "number"], ["==", ["-", rawX, rawX], 0]],
    [
      "all",
      ["==", ["typeof", rawX], "string"],
      hasDigitExpr(rawX),
      ["==", ["to-number", rawX, 0], ["to-number", rawX, 1]],
      ["==", ["-", ["to-number", rawX, 0], ["to-number", rawX, 0]], 0],
    ],
  ];
  const yValid = [
    "any",
    ["all", ["==", ["typeof", rawY], "number"], ["==", ["-", rawY, rawY], 0]],
    [
      "all",
      ["==", ["typeof", rawY], "string"],
      hasDigitExpr(rawY),
      ["==", ["to-number", rawY, 0], ["to-number", rawY, 1]],
      ["==", ["-", ["to-number", rawY, 0], ["to-number", rawY, 0]], 0],
    ],
  ];
  const xExpr = ["to-number", rawX, 0];
  const yExpr = ["to-number", rawY, 0];
  const hasBothExpr = ["all", ["has", spec.xField], ["has", spec.yField], xValid, yValid];
  const cases: unknown[] = ["case"];
  for (let r = 0; r < gridSize; r++) {
    for (let c = 0; c < gridSize; c++) {
      const conds: unknown[] = [hasBothExpr];
      if (c > 0) conds.push([">", xExpr, xBreaks[c - 1]]);
      if (c < gridSize - 1) conds.push(["<=", xExpr, xBreaks[c]]);
      if (r > 0) conds.push([">", yExpr, yBreaks[r - 1]]);
      if (r < gridSize - 1) conds.push(["<=", yExpr, yBreaks[r]]);
      cases.push(["all", ...conds], matrix[r][c]);
    }
  }
  cases.push(missingColor);

  return {
    gridSize,
    xBreaks,
    yBreaks,
    matrix,
    features: classified,
    colorExpression: cases,
  };
}

function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Render an automatic 2D matrix SVG legend for a bivariate choropleth.
 * Safe against XSS: all user-provided axis labels are XML-escaped.
 */
export function renderBivariateLegendSvg(
  matrix: readonly (readonly string[])[],
  options?: { xLabel?: string; yLabel?: string; cellSize?: number },
): string {
  const n = matrix.length;
  const cell = Math.max(12, Math.min(64, options?.cellSize ?? 24));
  const pad = 26;
  const gridPx = n * cell;
  const width = gridPx + pad + 12;
  const height = gridPx + pad + 12;
  const rects: string[] = [];

  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      // Draw highest Y row at the top of the legend
      const y = 8 + (n - 1 - row) * cell;
      const x = pad + col * cell;
      const color = escapeXmlText(matrix[row][col]);
      rects.push(
        `<rect x="${x}" y="${y}" width="${cell}" height="${cell}" fill="${color}" stroke="#ffffff" stroke-width="0.75" />`,
      );
    }
  }

  const xText = escapeXmlText(options?.xLabel ?? "X ->");
  const yText = escapeXmlText(options?.yLabel ?? "Y ->");
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Bivariate legend">`,
    ...rects,
    `<text x="${pad + gridPx / 2}" y="${8 + gridPx + 16}" text-anchor="middle" font-size="10" font-family="sans-serif" fill="currentColor">${xText}</text>`,
    `<text x="12" y="${8 + gridPx / 2}" text-anchor="middle" font-size="10" font-family="sans-serif" fill="currentColor" transform="rotate(-90 12 ${8 + gridPx / 2})">${yText}</text>`,
    `</svg>`,
  ].join("");
}

/** Value-by-alpha per-feature modulation result. */
export interface ValueByAlphaEntry {
  readonly index: number;
  readonly value: number | null;
  readonly alphaWeight: number | null;
  readonly opacity: number;
}

/**
 * Compute per-feature opacity values for a value-by-alpha choropleth, mapping
 * `alphaField` across `[minOpacity, maxOpacity]` (clamped to `[0, 1]`).
 */
export function computeValueByAlpha(
  features: ReadonlyArray<Feature<Geometry | null>>,
  valueField: string,
  alphaField: string,
  options?: { minOpacity?: number; maxOpacity?: number; missingOpacity?: number },
): ValueByAlphaEntry[] {
  const minOp = Math.max(0, Math.min(1, options?.minOpacity ?? 0.12));
  const maxOp = Math.max(minOp, Math.min(1, options?.maxOpacity ?? 0.95));
  const missingOp = Math.max(0, Math.min(1, options?.missingOpacity ?? 0.08));

  let minW = Infinity;
  let maxW = -Infinity;
  for (const f of features) {
    const w = toStrictFinite(f.properties?.[alphaField]);
    if (w !== null) {
      if (w < minW) minW = w;
      if (w > maxW) maxW = w;
    }
  }
  if (!Number.isFinite(minW) || !Number.isFinite(maxW)) {
    minW = 0;
    maxW = 1;
  }
  const span = maxW - minW;

  return features.map((f, index) => {
    const value = toStrictFinite(f.properties?.[valueField]);
    const alphaWeight = toStrictFinite(f.properties?.[alphaField]);
    if (alphaWeight === null) {
      return { index, value, alphaWeight: null, opacity: missingOp };
    }
    const t = span > 0 ? Math.max(0, Math.min(1, (alphaWeight - minW) / span)) : 1;
    return {
      index,
      value,
      alphaWeight,
      opacity: minOp + (maxOp - minOp) * t,
    };
  });
}

/** One layer in a multi-layer cartographic symbol stack. */
export type SymbolStackPass =
  | {
      readonly kind: "casing";
      readonly color: string;
      readonly width: number;
      readonly opacity?: number;
    }
  | {
      readonly kind: "glow";
      readonly color: string;
      readonly width: number;
      readonly blur: number;
      readonly opacity?: number;
    }
  | {
      readonly kind: "stroke";
      readonly color: string;
      readonly width: number;
      readonly dasharray?: readonly number[];
      readonly opacity?: number;
    }
  | { readonly kind: "fill"; readonly color: string; readonly opacity?: number }
  | { readonly kind: "hatch"; readonly patternId: string; readonly opacity?: number };

/** Compiled MapLibre GL style layer stub produced by {@link compileSymbolStack}. */
export interface CompiledSymbolStackLayer {
  readonly id: string;
  readonly source: string;
  readonly type: "fill" | "line";
  readonly paint: Record<string, unknown>;
}

/**
 * Compile a multi-layer symbol stack (glow, casing, stroke, fill, hatch) into
 * ordered MapLibre GL style layer specifications (bottom-to-top draw order).
 */
export function compileSymbolStack(
  baseId: string,
  sourceId: string,
  passes: readonly SymbolStackPass[],
): CompiledSymbolStackLayer[] {
  return passes.map((pass, index) => {
    const id = `${baseId}__stack_${index}_${pass.kind}`;
    switch (pass.kind) {
      case "glow":
        return {
          id,
          source: sourceId,
          type: "line",
          paint: {
            "line-color": pass.color,
            "line-width": pass.width,
            "line-blur": pass.blur,
            "line-opacity": pass.opacity ?? 0.45,
          },
        };
      case "casing":
        return {
          id,
          source: sourceId,
          type: "line",
          paint: {
            "line-color": pass.color,
            "line-width": pass.width,
            "line-opacity": pass.opacity ?? 1,
          },
        };
      case "stroke":
        return {
          id,
          source: sourceId,
          type: "line",
          paint: {
            "line-color": pass.color,
            "line-width": pass.width,
            "line-opacity": pass.opacity ?? 1,
            ...(pass.dasharray && pass.dasharray.length > 0
              ? { "line-dasharray": [...pass.dasharray] }
              : {}),
          },
        };
      case "fill":
        return {
          id,
          source: sourceId,
          type: "fill",
          paint: {
            "fill-color": pass.color,
            "fill-opacity": pass.opacity ?? 0.85,
          },
        };
      case "hatch":
        return {
          id,
          source: sourceId,
          type: "fill",
          paint: {
            "fill-pattern": pass.patternId,
            "fill-opacity": pass.opacity ?? 0.65,
          },
        };
    }
  });
}

/** Input Origin-Destination flow record. */
export interface OdFlowRecord {
  readonly id?: string;
  readonly origin: readonly [lng: number, lat: number];
  readonly destination: readonly [lng: number, lat: number];
  readonly weight: number;
  readonly properties?: Record<string, unknown>;
}

/**
 * Generate curved quadratic Bezier Origin-Destination (OD) flow arcs as a
 * GeoJSON `FeatureCollection<LineString>` with normalized stroke width attributes.
 */
export function buildOdFlowArcs(
  flows: readonly OdFlowRecord[],
  options?: {
    segments?: number;
    curvature?: number;
    minWidth?: number;
    maxWidth?: number;
  },
): FeatureCollection<LineString> {
  const segments = Math.max(4, Math.min(64, Math.round(options?.segments ?? 24)));
  const curvature = options?.curvature ?? 0.25;
  const minW = options?.minWidth ?? 1;
  const maxW = Math.max(minW, options?.maxWidth ?? 8);

  let minWeight = Infinity;
  let maxWeight = -Infinity;
  for (const flow of flows) {
    if (Number.isFinite(flow.weight)) {
      if (flow.weight < minWeight) minWeight = flow.weight;
      if (flow.weight > maxWeight) maxWeight = flow.weight;
    }
  }
  if (!Number.isFinite(minWeight) || !Number.isFinite(maxWeight)) {
    minWeight = 0;
    maxWeight = 1;
  }
  const weightSpan = maxWeight - minWeight;

  const features: Feature<LineString>[] = [];
  for (let i = 0; i < flows.length; i++) {
    const flow = flows[i];
    const [x0, y0] = flow.origin;
    const [x1, y1] = flow.destination;
    if (
      !Number.isFinite(x0) ||
      !Number.isFinite(y0) ||
      !Number.isFinite(x1) ||
      !Number.isFinite(y1)
    ) {
      continue;
    }
    const dx = x1 - x0;
    const dy = y1 - y0;
    const midX = (x0 + x1) / 2;
    const midY = (y0 + y1) / 2;
    // Perpendicular offset for smooth curved arc; preserve exact supplied endpoints.
    const ctrlX = midX - dy * curvature;
    const ctrlY = Math.max(-90, Math.min(90, midY + dx * curvature));

    const coords: Position[] = [];
    for (let s = 0; s <= segments; s++) {
      if (s === 0) {
        coords.push([x0, y0]);
        continue;
      }
      if (s === segments) {
        coords.push([x1, y1]);
        continue;
      }
      const t = s / segments;
      const omt = 1 - t;
      const lng = omt * omt * x0 + 2 * omt * t * ctrlX + t * t * x1;
      const lat = Math.max(-90, Math.min(90, omt * omt * y0 + 2 * omt * t * ctrlY + t * t * y1));
      coords.push([lng, lat]);
    }

    const tWeight =
      Number.isFinite(flow.weight) && weightSpan > 0
        ? Math.max(0, Math.min(1, (flow.weight - minWeight) / weightSpan))
        : 0.5;
    const strokeWidth = minW + (maxW - minW) * tWeight;

    features.push({
      type: "Feature",
      id: flow.id ?? `flow-${i}`,
      geometry: { type: "LineString", coordinates: coords },
      properties: {
        ...(flow.properties ?? {}),
        weight: flow.weight,
        strokeWidth,
      },
    });
  }

  return { type: "FeatureCollection", features };
}

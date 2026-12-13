/**
 * Pure helpers connecting `@geolibre/core`'s bivariate cartography module to
 * the Vector Style panel and the on-map Legend panel.
 */

import {
  BIVARIATE_PALETTE_4X4,
  BIVARIATE_PALETTES_3X3,
  buildOdFlowArcs,
  classifyBivariateFeatures,
  compileSymbolStack,
  computeValueByAlpha,
  renderBivariateLegendSvg,
  type BivariateChoroplethResult,
  type BivariateChoroplethSpec,
  type BivariateClassificationMethod,
  type BivariateGridSize,
  type BivariatePaletteId,
  type CompiledSymbolStackLayer,
  type GeoLibreLayer,
  type LayerStyle,
  type OdFlowRecord,
  type SymbolStackPass,
} from "@geolibre/core";
import type { Feature, FeatureCollection, Geometry, LineString } from "geojson";

/** Metadata stored on `layer.metadata.bivariateChoropleth` when applied. */
export interface PersistedBivariateMetadata {
  readonly xField: string;
  readonly yField: string;
  readonly gridSize: BivariateGridSize;
  readonly method: BivariateClassificationMethod;
  readonly palette: BivariatePaletteId;
  readonly xLabel: string;
  readonly yLabel: string;
  readonly matrix: readonly (readonly string[])[];
  readonly expression?: string;
}

export const BIVARIATE_PALETTE_OPTIONS = [
  { id: "stevens-pink-blue", labelKey: "style.bivariate.palettes.stevensPinkBlue" },
  { id: "joshua-purple-teal", labelKey: "style.bivariate.palettes.purpleTeal" },
  { id: "brown-blue", labelKey: "style.bivariate.palettes.sageBlue" },
  { id: "viridian-gold", labelKey: "style.bivariate.palettes.viridianGold" },
] as const satisfies readonly { readonly id: BivariatePaletteId; readonly labelKey: string }[];

export type SymbolStackPresetId = "casing-stroke" | "glow-stroke" | "fill-hatch";

export const SYMBOL_STACK_PRESET_OPTIONS = [
  { id: "casing-stroke", labelKey: "style.bivariate.stackPresets.casingStroke" },
  { id: "glow-stroke", labelKey: "style.bivariate.stackPresets.glowStroke" },
  { id: "fill-hatch", labelKey: "style.bivariate.stackPresets.fillHatch" },
] as const satisfies readonly { readonly id: SymbolStackPresetId; readonly labelKey: string }[];

/** Read persisted bivariate choropleth metadata from a store layer, if valid. */
export function readPersistedBivariate(
  layer: Pick<GeoLibreLayer, "metadata">,
): PersistedBivariateMetadata | null {
  const raw = layer.metadata?.bivariateChoropleth;
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate.xField !== "string" ||
    typeof candidate.yField !== "string" ||
    (candidate.gridSize !== 3 && candidate.gridSize !== 4) ||
    !Array.isArray(candidate.matrix) ||
    candidate.matrix.length !== candidate.gridSize
  ) {
    return null;
  }
  const method: BivariateClassificationMethod =
    candidate.method === "equal-interval" ? "equal-interval" : "quantile";
  const palette: BivariatePaletteId =
    typeof candidate.palette === "string" &&
    Object.prototype.hasOwnProperty.call(BIVARIATE_PALETTES_3X3, candidate.palette)
      ? (candidate.palette as BivariatePaletteId)
      : "stevens-pink-blue";
  return {
    xField: candidate.xField,
    yField: candidate.yField,
    gridSize: candidate.gridSize,
    method,
    palette,
    xLabel: typeof candidate.xLabel === "string" ? candidate.xLabel : candidate.xField,
    yLabel: typeof candidate.yLabel === "string" ? candidate.yLabel : candidate.yField,
    matrix: candidate.matrix as readonly (readonly string[])[],
    ...(typeof candidate.expression === "string" ? { expression: candidate.expression } : {}),
  };
}

/** Resolve the color matrix for a grid size and palette id. */
export function bivariateMatrixFor(
  gridSize: BivariateGridSize,
  palette: BivariatePaletteId,
): readonly (readonly string[])[] {
  return gridSize === 4 ? BIVARIATE_PALETTE_4X4 : BIVARIATE_PALETTES_3X3[palette];
}

/**
 * Classify features into a bivariate choropleth and build both the MapLibre
 * style patch (`vectorStyleMode: "expression"`, `vectorStyleExpression`) and
 * the persisted metadata + SVG legend markup.
 */
export function buildBivariateStyleApplication(
  features: ReadonlyArray<Feature<Geometry | null>>,
  spec: BivariateChoroplethSpec,
): {
  readonly result: BivariateChoroplethResult;
  readonly stylePatch: Partial<LayerStyle>;
  readonly metadata: PersistedBivariateMetadata;
  readonly legendSvg: string;
  readonly validCount: number;
} {
  const gridSize: BivariateGridSize = spec.gridSize ?? 3;
  const method: BivariateClassificationMethod = spec.method ?? "quantile";
  const palette: BivariatePaletteId = spec.palette ?? "stevens-pink-blue";
  const xLabel = spec.xLabel?.trim() || spec.xField;
  const yLabel = spec.yLabel?.trim() || spec.yField;
  const result = classifyBivariateFeatures(features, {
    ...spec,
    gridSize,
    method,
    palette,
  });
  const legendSvg = renderBivariateLegendSvg(result.matrix, {
    xLabel,
    yLabel,
    cellSize: gridSize === 4 ? 18 : 22,
  });
  const validCount = result.features.reduce((acc, f) => acc + (f.valid ? 1 : 0), 0);
  const expressionJson = JSON.stringify(result.colorExpression);
  return {
    result,
    stylePatch: {
      vectorStyleMode: "expression",
      vectorStyleExpression: expressionJson,
    },
    metadata: {
      xField: spec.xField,
      yField: spec.yField,
      gridSize,
      method,
      palette,
      xLabel,
      yLabel,
      matrix: result.matrix,
      expression: expressionJson,
    },
    legendSvg,
    validCount,
  };
}

/** Encode an SVG string safely as a data URL for `<img src>` rendering. */
export function svgToDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** Compute value-by-alpha opacity summary and feature-level opacity values. */
export function buildValueByAlphaSummary(
  features: ReadonlyArray<Feature<Geometry | null>>,
  valueField: string,
  alphaField: string,
  options?: { minOpacity?: number; maxOpacity?: number },
): {
  readonly count: number;
  readonly validCount: number;
  readonly minOpacity: number;
  readonly maxOpacity: number;
  readonly meanOpacity: number;
} {
  const entries = computeValueByAlpha(features, valueField, alphaField, options);
  if (entries.length === 0) {
    return { count: 0, validCount: 0, minOpacity: 0, maxOpacity: 0, meanOpacity: 0 };
  }
  let validCount = 0;
  let minOpacity = Infinity;
  let maxOpacity = -Infinity;
  let sum = 0;
  for (const entry of entries) {
    if (entry.alphaWeight !== null) validCount += 1;
    if (entry.opacity < minOpacity) minOpacity = entry.opacity;
    if (entry.opacity > maxOpacity) maxOpacity = entry.opacity;
    sum += entry.opacity;
  }
  return {
    count: entries.length,
    validCount,
    minOpacity,
    maxOpacity,
    meanOpacity: sum / entries.length,
  };
}

/**
 * Apply per-feature value-by-alpha opacities onto a cloned GeoJSON
 * `FeatureCollection` using simplestyle `fill-opacity` and `stroke-opacity`
 * properties so each feature renders with its own data-driven transparency
 * once `simpleStyleEnabled: true` is active on the layer.
 */
export function applyValueByAlphaToFeatures<G extends Geometry | null = Geometry>(
  features: ReadonlyArray<Feature<G>>,
  valueField: string,
  alphaField: string,
  options?: { minOpacity?: number; maxOpacity?: number },
): {
  readonly geojson: FeatureCollection<G>;
  readonly validCount: number;
  readonly minOpacity: number;
  readonly maxOpacity: number;
} {
  const entries = computeValueByAlpha(features, valueField, alphaField, options);
  let validCount = 0;
  let minOpacity = Infinity;
  let maxOpacity = -Infinity;
  const nextFeatures: Feature<G>[] = features.map((feature, idx) => {
    const entry = entries[idx];
    const op = Number((entry?.opacity ?? 0.5).toFixed(3));
    if (entry?.alphaWeight !== null) validCount += 1;
    if (op < minOpacity) minOpacity = op;
    if (op > maxOpacity) maxOpacity = op;
    return {
      ...feature,
      properties: {
        ...(feature.properties ?? {}),
        "fill-opacity": op,
        "marker-opacity": op,
        "stroke-opacity": Math.min(1, Number((op + 0.15).toFixed(3))),
      },
    };
  });
  return {
    geojson: { type: "FeatureCollection", features: nextFeatures },
    validCount,
    minOpacity: Number.isFinite(minOpacity) ? minOpacity : 0,
    maxOpacity: Number.isFinite(maxOpacity) ? maxOpacity : 0,
  };
}

/** Compile a named multi-layer symbol stack for a vector layer. */
export function compileLayerSymbolStackPreset(
  layerId: string,
  sourceId: string,
  preset: SymbolStackPresetId,
  accentColor: string,
): {
  readonly layers: readonly CompiledSymbolStackLayer[];
  readonly stylePatch: Partial<LayerStyle>;
} {
  let passes: SymbolStackPass[];
  let stylePatch: Partial<LayerStyle>;
  switch (preset) {
    case "casing-stroke":
      passes = [
        { kind: "casing", color: "#ffffff", width: 5, opacity: 0.9 },
        { kind: "stroke", color: accentColor, width: 2.5, opacity: 1 },
      ];
      stylePatch = { strokeColor: accentColor, strokeWidth: 2.5 };
      break;
    case "glow-stroke":
      passes = [
        { kind: "glow", color: accentColor, width: 8, blur: 4, opacity: 0.45 },
        { kind: "stroke", color: accentColor, width: 2, opacity: 1 },
      ];
      stylePatch = { strokeColor: accentColor, strokeWidth: 2 };
      break;
    case "fill-hatch":
      passes = [
        { kind: "fill", color: accentColor, opacity: 0.55 },
        {
          kind: "hatch",
          patternId: `geolibre-pattern-hatch-${accentColor.replace("#", "").toLowerCase()}`,
          opacity: 0.65,
        },
      ];
      stylePatch = {
        fillColor: accentColor,
        fillOpacity: 0.55,
        fillPattern: "hatch",
        fillPatternColor: accentColor,
      };
      break;
  }
  return {
    layers: compileSymbolStack(layerId, sourceId, passes),
    stylePatch,
  };
}

function toFiniteNumber(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "string" && raw.trim() !== "") return Number(raw);
  return Number.NaN;
}

/** Build curved OD flow arcs from a feature collection carrying origin/destination numeric fields. */
export function buildOdFlowArcsFromFeatures(
  features: ReadonlyArray<Feature<Geometry | null>>,
  fields: {
    readonly originLng: string;
    readonly originLat: string;
    readonly destLng: string;
    readonly destLat: string;
    readonly weightField?: string;
  },
  options?: { curvature?: number; segments?: number },
): FeatureCollection<LineString> {
  const records: OdFlowRecord[] = [];
  for (let i = 0; i < features.length; i++) {
    const props = features[i].properties;
    if (!props) continue;
    const oLng = toFiniteNumber(props[fields.originLng]);
    const oLat = toFiniteNumber(props[fields.originLat]);
    const dLng = toFiniteNumber(props[fields.destLng]);
    const dLat = toFiniteNumber(props[fields.destLat]);
    if (
      !Number.isFinite(oLng) ||
      !Number.isFinite(oLat) ||
      !Number.isFinite(dLng) ||
      !Number.isFinite(dLat) ||
      oLat < -90 ||
      oLat > 90 ||
      dLat < -90 ||
      dLat > 90 ||
      oLng < -180 ||
      oLng > 180 ||
      dLng < -180 ||
      dLng > 180
    ) {
      continue;
    }
    // Unwrap shortest antimeridian longitude delta so trans-Pacific arcs cross
    // the date line instead of looping across longitude 0.
    let unwrappedDestLng = dLng;
    if (unwrappedDestLng - oLng > 180) unwrappedDestLng -= 360;
    else if (unwrappedDestLng - oLng < -180) unwrappedDestLng += 360;
    const rawWeight = fields.weightField ? toFiniteNumber(props[fields.weightField]) : 1;
    records.push({
      id: features[i].id !== undefined ? String(features[i].id) : `flow-${i}`,
      origin: [oLng, oLat],
      destination: [unwrappedDestLng, dLat],
      weight: Number.isFinite(rawWeight) ? rawWeight : 1,
      properties: { ...props },
    });
  }
  const arcs = buildOdFlowArcs(records, options);
  return {
    type: "FeatureCollection",
    features: arcs.features.map((feat) => {
      const sw = feat.properties?.strokeWidth;
      return typeof sw === "number" && Number.isFinite(sw)
        ? {
            ...feat,
            properties: {
              ...feat.properties,
              "stroke-width": sw,
            },
          }
        : feat;
    }),
  };
}

import {
  DEFAULT_LAYER_STYLE,
  circleRadiusValue,
  extrusionBaseValue,
  extrusionColorValue,
  extrusionHeightValue,
  getGeoArrowColumnValue,
  heatmapRampColors,
  isColumnValueValid,
  isGeoArrowBatch,
  lineWidthValue,
  scaleByOpacity as scaleOpacityValue,
  simpleStyleNumberValue,
  strokeBlurValue,
  strokeDashValue,
  strokeOpacityPaintValue,
  strokeOpacityValue,
  vectorCircleColorValue,
  vectorFillColorValue,
  vectorFillOpacityValue,
  vectorLineColorValue,
  vectorOutlineColorValue,
  vectorStrokeWidthValue,
  type GeoArrowBatch,
  type LayerStyle,
} from "@geolibre/core";
import type { ExpressionSpecification, PropertyValueSpecification } from "maplibre-gl";
import { LAYER_OPACITY_FOR_BLEND, isBlending, layerBlendModesSupported } from "./layer-blend-modes";

function styleValue<K extends keyof LayerStyle>(style: LayerStyle, key: K): LayerStyle[K] {
  return style[key] ?? DEFAULT_LAYER_STYLE[key];
}

// The core fold, typed as the paint value MapLibre's layer specs take.
function scaleByOpacity(
  value: number | unknown[],
  opacity: number,
): PropertyValueSpecification<number> {
  return scaleOpacityValue(value, opacity) as PropertyValueSpecification<number>;
}

/**
 * The `*-layer-opacity` a fill or line layer renders with: just under 1 while
 * the layer blends, so MapLibre flattens it into a scratch framebuffer and
 * composites it in the single draw `layer-blend-modes` applies the mode to.
 *
 * Also gated on support, so a build where the render wrappers failed to install
 * is fully inert rather than only visually inert: a project saved with a blend
 * mode would otherwise still pay for a render-to-texture pass per blended
 * layer, compositing a mode that nothing is left to apply.
 */
function layerOpacityForBlend(style: LayerStyle): number {
  return isBlending(style.blendMode) && layerBlendModesSupported() ? LAYER_OPACITY_FOR_BLEND : 1;
}

/**
 * Whether a polygon's fill draws its 1px hairline outline in the stroke color.
 * Only a solid, opaque stroke keeps it: the line layer draws the real outline,
 * and a hairline under a dashed or translucent one would show through. A
 * simplestyle layer drops it too, since any feature's own `stroke-opacity` can
 * make its outline translucent. That is deliberately per layer rather than per
 * feature: scanning the data for the property would cost a pass over every
 * feature on each sync, and the line layer draws the outline either way, so
 * only the hairline under it goes.
 *
 * @param style - The layer style.
 * @returns True when the fill layer should outline polygons in the stroke color.
 */
export function fillOutlineDrawn(style: LayerStyle): boolean {
  return (
    strokeDashValue(style) === null &&
    strokeOpacityValue(style) >= 1 &&
    styleValue(style, "simpleStyleEnabled") !== true
  );
}

/**
 * Paint properties the builders here leave out when the style does not set
 * them (a solid line's dash, a sharp line's blur, the fill hairline under a
 * dashed or translucent stroke), by layer type. The builders stay valid style
 * spec, so their output can go straight to `addLayer`; an update of an
 * existing layer has to clear a value an earlier style set, which is what
 * {@link withPaintResets} adds.
 */
const RESETTABLE_PAINT: Readonly<Record<string, readonly string[]>> = {
  line: ["line-dasharray", "line-blur"],
  fill: ["fill-outline-color"],
};

/**
 * Whether a paint property is one the builders may leave out, and so one an
 * update may reset (see {@link withPaintResets}).
 *
 * @param property - A paint property name.
 * @returns True for `line-dasharray`, `line-blur` and `fill-outline-color`.
 */
export function paintBuilderMayReset(property: string): boolean {
  return Object.values(RESETTABLE_PAINT).some((keys) => keys.includes(property));
}

/**
 * A builder's paint for updating an existing layer of `type`: each property
 * the builder left out gets `null`, the value `setPaintProperty` takes as a
 * reset, so a dash, blur or hairline an earlier style set is cleared. Not for
 * `addLayer`, which rejects `null`.
 *
 * @param type - The style layer type (`line`, `fill`, ...).
 * @param paint - The builder's paint.
 * @returns The paint plus a `null` for each property to reset.
 */
export function withPaintResets(
  type: string,
  paint: Record<string, unknown>,
): Record<string, unknown> {
  const keys = RESETTABLE_PAINT[type];
  if (!keys) return paint;
  const resets = Object.fromEntries(
    keys.filter((key) => !(key in paint)).map((key) => [key, null]),
  );
  return { ...paint, ...resets };
}

/** The fill paint for a layer style, as valid style spec (no `null` values). */
export function fillPaint(style: LayerStyle, opacity: number) {
  return {
    "fill-color": vectorFillColorValue(style) as PropertyValueSpecification<string>,
    "fill-opacity": scaleByOpacity(
      vectorFillOpacityValue(
        style,
        simpleStyleNumberValue(style, "fill-opacity", styleValue(style, "fillOpacity")),
      ),
      opacity,
    ),
    // vectorLineColorValue honors simpleStyle's per-feature stroke property; in
    // expression mode it also applies the user's expression to the hairline
    // outline (matching the separate line layer that draws the polygon stroke).
    // A dashed or translucent stroke leaves the hairline out (MapLibre then
    // draws the fill's own edge in the fill color), or its solid, opaque edge
    // would show through the gaps. See withPaintResets for the update path.
    ...(fillOutlineDrawn(style)
      ? { "fill-outline-color": vectorLineColorValue(style) as PropertyValueSpecification<string> }
      : {}),
    // Elects MapLibre's render-to-texture composite so the layer blends as one
    // surface instead of once per overlapping polygon. Always emitted (rather
    // than only while blending) because `ensureLayer` only writes the paint
    // keys it is handed, so clearing a blend mode has to restore the 1.
    "fill-layer-opacity": layerOpacityForBlend(style),
  };
}

function extrusionHeightPaintValue(style: LayerStyle): PropertyValueSpecification<number> {
  // Shared with the Add Vector Layer control mapping (vector-layer-sync) so
  // both render-paths extrude to the same height.
  return extrusionHeightValue(style) as PropertyValueSpecification<number>;
}

function extrusionColorPaintValue(style: LayerStyle): PropertyValueSpecification<string> {
  return extrusionColorValue(style) as PropertyValueSpecification<string>;
}

export function fillExtrusionPaint(style: LayerStyle, opacity: number) {
  return {
    "fill-extrusion-color": extrusionColorPaintValue(style),
    "fill-extrusion-opacity": styleValue(style, "extrusionOpacity") * opacity,
    "fill-extrusion-height": extrusionHeightPaintValue(style),
    "fill-extrusion-base": extrusionBaseValue(style) as PropertyValueSpecification<number>,
    "fill-extrusion-vertical-gradient": true,
  };
}

/**
 * The line paint for a layer style, as valid style spec: a solid line has no
 * `line-dasharray` and a sharp one no `line-blur` (see withPaintResets).
 */
export function linePaint(style: LayerStyle, opacity: number) {
  const dash = strokeDashValue(style);
  const blur = strokeBlurValue(style);
  return {
    "line-color": vectorLineColorValue(style) as PropertyValueSpecification<string>,
    "line-width": lineWidthValue(style) as unknown as PropertyValueSpecification<number>,
    "line-opacity": scaleByOpacity(strokeOpacityPaintValue(style), opacity),
    ...(dash ? { "line-dasharray": dash as unknown as PropertyValueSpecification<number[]> } : {}),
    ...(blur > 0 ? { "line-blur": blur } : {}),
    // See the note on `fill-layer-opacity` in fillPaint.
    "line-layer-opacity": layerOpacityForBlend(style),
  };
}

export function circlePaint(style: LayerStyle, opacity: number) {
  return {
    "circle-color": vectorCircleColorValue(style) as PropertyValueSpecification<string>,
    "circle-radius": circleRadiusValue(style) as PropertyValueSpecification<number>,
    "circle-opacity": scaleByOpacity(
      vectorFillOpacityValue(
        style,
        simpleStyleNumberValue(style, "marker-opacity", styleValue(style, "fillOpacity")),
      ),
      opacity,
    ),
    "circle-stroke-color": vectorOutlineColorValue(style) as PropertyValueSpecification<string>,
    "circle-stroke-width": vectorStrokeWidthValue(
      style,
      styleValue(style, "strokeWidth"),
    ) as PropertyValueSpecification<number>,
    // Fade the outline with the layer opacity (and let it be set explicitly)
    // so story playback can fully hide a point instead of leaving a hollow
    // ring, and so the stroke is restored when playback ends (#934).
    "circle-stroke-opacity": scaleByOpacity(strokeOpacityPaintValue(style), opacity),
  };
}

export function heatmapColorRampExpression(colors: readonly string[]): ExpressionSpecification {
  const expression: unknown[] = [
    "interpolate",
    ["linear"],
    ["heatmap-density"],
    0,
    "rgba(0,0,0,0)",
  ];
  colors.forEach((color, index) => {
    expression.push((index + 1) / colors.length, color);
  });
  return expression as ExpressionSpecification;
}

export type HeatmapWeightData =
  | { features?: readonly { properties?: Record<string, unknown> | null }[] }
  | GeoArrowBatch;

const heatmapWeightMaxCache = new WeakMap<object, Map<string, number | null>>();

/**
 * The largest positive value of a layer's heatmap weight field, which
 * {@link heatmapPaint} divides every weight by.
 *
 * MapLibre adds a feature's raw weight into the density, and its ramp
 * saturates once the density reaches 1, so a field such as a city population
 * (millions) painted the whole surface the top color at any intensity
 * (GeoLibre#3471). Scaling into 0..1 by the field maximum (QGIS's automatic
 * "maximum value") makes the heaviest point weigh what an unweighted point
 * does, leaving intensity to tune the look. Results are memoized per `features`
 * array or {@link GeoArrowBatch} object and weight property name, matching the
 * store's immutable-collection convention (see `derived-geometry.ts`): callers
 * that mutate feature properties must pass a new `features` array reference to
 * invalidate the cached maximum.
 *
 * @param style - The layer style (reads `heatmapWeightProperty`).
 * @param data - The layer's in-memory GeoJSON or GeoArrow features, when it has them.
 * @returns The field maximum, or `null` with no weight field, no in-memory
 *   features, or no positive value (the raw weight is used then).
 */
export function heatmapWeightMax(
  style: LayerStyle,
  data: HeatmapWeightData | null | undefined,
): number | null {
  const property = styleValue(style, "heatmapWeightProperty").trim();
  if (property === "" || !data || typeof data !== "object") return null;

  const cacheKey: object | null = isGeoArrowBatch(data)
    ? data
    : "features" in data && Array.isArray(data.features)
      ? data.features
      : null;
  if (!cacheKey) return null;

  let byProperty = heatmapWeightMaxCache.get(cacheKey);
  if (byProperty?.has(property)) {
    return byProperty.get(property) ?? null;
  }

  let max = 0;
  if (isGeoArrowBatch(data)) {
    if (data.columns) {
      const colIdx = data.columns.names.indexOf(property);
      if (colIdx !== -1) {
        const col = data.columns.columns[colIdx];
        if (col.kind === "int32" || col.kind === "float64") {
          const { values, nulls } = col;
          for (let i = 0; i < data.featureCount; i += 1) {
            if (!isColumnValueValid(nulls, i)) continue;
            const value = values[i];
            if (Number.isFinite(value) && value > max) max = value;
          }
        } else {
          for (let i = 0; i < data.featureCount; i += 1) {
            const value = heatmapWeightNumber(getGeoArrowColumnValue(col, i));
            if (Number.isFinite(value) && value > max) max = value;
          }
        }
      }
    } else if (data.properties) {
      for (let i = 0; i < data.properties.length; i += 1) {
        const value = heatmapWeightNumber(data.properties[i]?.[property]);
        if (Number.isFinite(value) && value > max) max = value;
      }
    }
  } else {
    const features = (
      data as { features: readonly { properties?: Record<string, unknown> | null }[] }
    ).features;
    for (const feature of features) {
      const value = heatmapWeightNumber(feature?.properties?.[property]);
      if (Number.isFinite(value) && value > max) max = value;
    }
  }

  const result = max > 0 ? max : null;
  if (!byProperty) {
    byProperty = new Map();
    heatmapWeightMaxCache.set(cacheKey, byProperty);
  }
  byProperty.set(property, result);
  return result;
}

/**
 * A heatmap weight value as MapLibre's `to-number` reads it: numbers,
 * numeric strings and booleans convert with `Number`; anything else is NaN.
 * Shared by the field-maximum scan and the ArcGIS weight bake so both agree on
 * which values count.
 *
 * @param raw - A feature property value.
 * @returns The numeric value, or NaN.
 */
export function heatmapWeightNumber(raw: unknown): number {
  if (typeof raw === "number" || typeof raw === "boolean") return Number(raw);
  if (typeof raw === "string" && raw.trim() !== "") return Number(raw);
  return NaN;
}

function heatmapWeight(
  style: LayerStyle,
  weightMax: number | null | undefined,
): PropertyValueSpecification<number> {
  const property = styleValue(style, "heatmapWeightProperty").trim();
  if (property === "") return 1;
  const weight = ["max", 0, ["to-number", ["get", property], 0]];
  return (
    weightMax !== null && weightMax !== undefined && Number.isFinite(weightMax) && weightMax > 0
      ? ["/", weight, weightMax]
      : weight
  ) as PropertyValueSpecification<number>;
}

/**
 * The heatmap layer paint.
 *
 * @param style - The layer style.
 * @param opacity - The effective layer opacity.
 * @param weightMax - The weight field's maximum (see {@link heatmapWeightMax});
 *   weights are divided by it so they fall in 0..1. Omit to use raw weights.
 * @returns The `heatmap-*` paint properties.
 */
export function heatmapPaint(style: LayerStyle, opacity: number, weightMax?: number | null) {
  return {
    "heatmap-radius": styleValue(style, "heatmapRadius"),
    "heatmap-intensity": styleValue(style, "heatmapIntensity"),
    "heatmap-weight": heatmapWeight(style, weightMax),
    "heatmap-opacity": opacity,
    "heatmap-color": heatmapColorRampExpression(heatmapRampColors(style)),
  };
}

export function clusterCirclePaint(style: LayerStyle, opacity: number) {
  return {
    // Cluster bubbles take the layer's fill color; size steps up with the count.
    "circle-color": styleValue(style, "fillColor"),
    "circle-radius": [
      "step",
      ["get", "point_count"],
      16,
      50,
      22,
      200,
      30,
    ] as PropertyValueSpecification<number>,
    "circle-opacity": styleValue(style, "fillOpacity") * opacity,
    "circle-stroke-color": styleValue(style, "strokeColor"),
    "circle-stroke-width": styleValue(style, "strokeWidth"),
    // Keep the cluster outline in step with its fill so the layer opacity (and
    // story fades) hide the whole bubble, mirroring {@link circlePaint} (#934).
    "circle-stroke-opacity": scaleByOpacity(strokeOpacityPaintValue(style), opacity),
  };
}

export function rasterPaint(style: LayerStyle, opacity: number) {
  return {
    "raster-opacity": opacity,
    "raster-brightness-min": styleValue(style, "rasterBrightnessMin"),
    "raster-brightness-max": styleValue(style, "rasterBrightnessMax"),
    "raster-saturation": styleValue(style, "rasterSaturation"),
    "raster-contrast": styleValue(style, "rasterContrast"),
    "raster-hue-rotate": styleValue(style, "rasterHueRotate"),
  };
}

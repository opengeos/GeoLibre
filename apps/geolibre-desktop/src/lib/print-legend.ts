/**
 * Pure legend construction for the Print Layout composer. Kept free of DOM and
 * PDF dependencies so it can be unit tested directly.
 */
import {
  diagramsSuppressedByPointRenderer,
  effectiveVectorRules,
  generatorSizeRange,
  compileLayerFilters,
  isHexColor,
  layerHasZCoordinates,
  normalizeHexColor,
  proportionalSizeRange,
  ruleBasedVisibilityFilter,
  mergeCategorizedStops,
  styleValue,
  VALUE_ARROW_EDGE,
  valueArrowRotation,
  valueArrowSettings,
  valueArrowStep,
  valueArrowSvg,
  type GeoLibreLayer,
  type GeometryGeneratorType,
  type LayerStyle,
  type LayerType,
  type LegendConfig,
  type LegendItemOverride,
  type MarkerShape,
  type ProportionalSizeRange,
  type ValueArrowSettings,
  type VectorStyleStop,
} from "@geolibre/core";
import {
  awaitsGeometryBuffer,
  generatedGeometryForStyle,
  VALUE_ARROW_VALUE_PROPERTY,
} from "@geolibre/map/derived-geometry";
import type { FeatureCollection } from "geojson";
import type { LegendEntry, LegendMarker, LegendSwatch } from "./print-layout";

/** Layer types styled as vectors (colored fills the legend can represent). */
const VECTOR_TYPES: ReadonlySet<LayerType> = new Set<LayerType>([
  "geojson",
  "flatgeobuf",
  "geoparquet",
  "vector-tiles",
  "pmtiles",
  "duckdb-query",
  "deckgl-viz",
]);

/** Layer types with no meaningful single-swatch legend representation. */
export const NON_LEGEND_TYPES: ReadonlySet<LayerType> = new Set<LayerType>([
  "lidar",
  "gaussian-splat",
  "3d-tiles",
  "video",
  "image",
]);

const NEUTRAL_SWATCH = "#94a3b8";
const MAX_RAMP_SWATCHES = 6;

type ActiveGeometryGeneratorType = Exclude<GeometryGeneratorType, "none">;

/** Localized names for the geometry-generator legend rows. */
export type GeometryGeneratorLegendLabels = Record<ActiveGeometryGeneratorType, string>;

/** English fallbacks for pure callers and tests that do not have an i18n context. */
export const DEFAULT_GEOMETRY_GENERATOR_LEGEND_LABELS: GeometryGeneratorLegendLabels = {
  centroid: "Centroids",
  "bounding-box": "Bounding boxes",
  "convex-hull": "Convex hulls",
  buffer: "Buffers",
  arrow: "Arrows",
};

/** Options shared by the Print Layout and on-map legend derivations. */
export interface GeometryGeneratorLegendOptions {
  labels?: Partial<GeometryGeneratorLegendLabels>;
  formatValue?: (value: number) => string;
  /** For the arrow values that `formatValue` would round too far. */
  locale?: string;
  /** Cap applied by the active renderer (e.g. ArcGIS's 99 px marker limit). */
  maxArrowLength?: number;
}

/** Display-ready description of a geometry-generator symbol layer. */
export interface GeometryGeneratorLegendParts {
  label: string;
  shape: "circle" | "square";
  fieldLabel?: string;
  swatches: LegendSwatch[];
}

/**
 * Upper bound on categorized class rows. Categories are nominal values, so
 * dropping one loses information no neighbouring row implies (unlike a
 * graduated ramp, where sampling still reads as the same continuous range) —
 * every class is listed and only a runaway class count is elided from the tail.
 * Mirrors the on-map auto legend's `MAX_LEGEND_ROWS` so both legends elide at
 * the same point; kept as a local copy because `auto-legend.ts` imports from
 * this module and the reverse import would be circular. Exported so
 * `tests/print-legend.test.ts` can fail if the two drift apart.
 */
export const MAX_CATEGORY_SWATCHES = 100;

/**
 * Build legend entries from the visible layers. Vector layers contribute a
 * colored swatch (or several, for graduated/categorized symbology); raster and
 * service layers contribute a single neutral swatch; 3D and media layers are
 * omitted.
 *
 * @param layers - All layers from the store, in render order (bottom first).
 * @param options - Localized generator labels and optional value formatting.
 * @returns Legend entries in top-of-stack-first order.
 */
export function buildLegend(
  layers: GeoLibreLayer[],
  options: GeometryGeneratorLegendOptions = {},
): LegendEntry[] {
  const entries: LegendEntry[] = [];
  // Render order in the store is bottom-first; legends read top-first.
  for (const layer of [...layers].reverse()) {
    if (!layer.visible) continue;
    const swatches = legendSwatchesForLayer(layer, options);
    // No swatches means a type with no meaningful legend representation.
    if (swatches.length === 0) continue;
    entries.push({ id: layer.id, name: layer.name, swatches });
  }
  return entries;
}

/**
 * The legend swatch(es) for a single layer, independent of its visibility.
 * Shared by {@link buildLegend} (which filters to visible layers) and the
 * Layers-panel row symbol (which shows a swatch even for hidden layers). Returns
 * an empty array for types with no meaningful legend representation
 * ({@link NON_LEGEND_TYPES}); every legend-able layer yields at least one swatch.
 */
export function legendSwatchesForLayer(
  layer: GeoLibreLayer,
  options: GeometryGeneratorLegendOptions = {},
): LegendSwatch[] {
  if (NON_LEGEND_TYPES.has(layer.type)) return [];

  if (isVectorStyledLayer(layer)) {
    const generator = geometryGeneratorLegendParts(layer, options);
    const isHeatmap =
      legendGeometryKind(layer) === "point" &&
      styleValue(layer.style, "pointRenderer") === "heatmap";
    const withGenerator = (base: LegendSwatch[], panelOffset?: number): LegendSwatch[] => {
      if (!generator) return base;
      // A formerly single-symbol entry becomes a grouped entry once the
      // generated geometry is appended. Give its otherwise-unlabelled base
      // swatch a useful caption so Print Layout never draws a blank row.
      const labelledBase = base.map((swatch) =>
        swatch.label === undefined ? { ...swatch, label: layer.name } : swatch,
      );
      const generated = generator.swatches.map((swatch, index) => ({
        ...swatch,
        generated: true,
        label: generator.fieldLabel
          ? `${generator.label} (${generator.fieldLabel}): ${swatch.label ?? ""}`
          : generator.label,
        ...(panelOffset !== undefined ? { panelRowIndex: panelOffset + index } : {}),
      }));
      return [...labelledBase, ...generated];
    };
    const mode = styleValue(layer.style, "vectorStyleMode");
    const savedStops = styleValue(layer.style, "vectorStyleStops");
    const stops =
      mode === "categorized" && Array.isArray(savedStops)
        ? mergeCategorizedStops(savedStops)
        : savedStops;
    // Diagram symbology adds one labeled swatch per charted attribute after the
    // base symbology's swatches, mirroring the QGIS legend.
    const diagrams = diagramSwatches(layer);
    const sizeRange = layerSupportsProportionalLegend(layer)
      ? proportionalSizeRange(layer.style)
      : null;
    // A marker layer's sized rows draw the marker (the map scales the sprite via
    // icon-size), not a plain circle. Mirrors the on-map auto legend so both
    // legends show the symbol the reader actually sees. Excluded for lines,
    // whose sized rows are strokes and which the map never draws a marker for.
    const sizeMarker =
      sizeRange && legendGeometryKind(layer) !== "line"
        ? (pointMarkerSwatch(layer.style)?.marker ?? undefined)
        : undefined;
    if (
      (mode === "graduated" || mode === "categorized") &&
      Array.isArray(stops) &&
      stops.length > 0
    ) {
      // Reduce once so color/label rows and proportional sizes stay paired when
      // the class list is long. A graduated ramp is a continuous range, so
      // sampling evenly still describes it; categories are discrete, so every
      // one is listed (GH #1608).
      const displayedIndices =
        mode === "categorized"
          ? stops.slice(0, MAX_CATEGORY_SWATCHES).map((_, index) => index)
          : sampleEvenly(
              stops.map((_, index) => index),
              Math.min(stops.length, MAX_RAMP_SWATCHES),
            );
      const displayedStops = displayedIndices.map((index) => stops[index]);
      // The on-map legend lists every class up to its own row cap, so a class's
      // panel row is its stop index.
      const ramp = withPanelRowIndices(rampSwatches(displayedStops, mode), displayedIndices);
      const classProperty = styleValue(layer.style, "vectorStyleProperty");
      const panelClassCount = Math.min(stops.length, MAX_CATEGORY_SWATCHES);
      // Same field classified and sized: merge sizes into the class rows so the
      // print legend matches the on-map auto-legend (one block, not two).
      if (sizeRange && mode === "graduated" && sizeRange.property === classProperty) {
        return withGenerator(
          [...sizeClassSwatches(ramp, displayedStops, sizeRange, sizeMarker), ...diagrams],
          isHeatmap ? diagrams.length : panelClassCount + diagrams.length,
        );
      }
      return withGenerator(
        [
          ...ramp,
          ...(sizeRange
            ? proportionalSizeSwatches(sizeRange, sizeRampColor(ramp, layer.style), sizeMarker)
            : []),
          ...diagrams,
        ],
        isHeatmap ? diagrams.length : panelClassCount + (sizeRange ? 3 : 0) + diagrams.length,
      );
    }
    if (mode === "rule-based") {
      const swatches = ruleSwatches(layer);
      if (swatches.length > 0) {
        const { rules, elseRule } = effectiveVectorRules(layer.style);
        const panelRuleCount =
          Math.min(rules.length, MAX_CATEGORY_SWATCHES) +
          (elseRule && isHexColor(elseRule.color) ? 1 : 0);
        return withGenerator(
          [
            ...swatches,
            ...(sizeRange
              ? proportionalSizeSwatches(
                  sizeRange,
                  sizeRampColor(swatches, layer.style),
                  sizeMarker,
                )
              : []),
            ...diagrams,
          ],
          isHeatmap ? diagrams.length : panelRuleCount + (sizeRange ? 3 : 0) + diagrams.length,
        );
      }
    }
    const singlePanelOffset =
      mode === "expression"
        ? undefined
        : isHeatmap
          ? diagrams.length
          : (sizeRange ? 3 : 0) + diagrams.length;
    // Single symbology with proportional sizing: the size ramp IS the legend.
    if (sizeRange) {
      return withGenerator(
        [
          ...proportionalSizeSwatches(
            sizeRange,
            styleValue(layer.style, "fillColor") || NEUTRAL_SWATCH,
            sizeMarker,
          ),
          ...diagrams,
        ],
        singlePanelOffset,
      );
    }
    const primary = pointMarkerSwatch(layer.style) ?? {
      color: styleValue(layer.style, "fillColor"),
    };
    return withGenerator([primary, ...diagrams], singlePanelOffset);
  }

  // Raster / service layers: a single neutral marker swatch.
  return [{ color: NEUTRAL_SWATCH }];
}

/**
 * Derive legend symbols for the companion geometry-generator layers.
 *
 * The visibility guards mirror the map's: generators require local features and
 * are suppressed while the layer is drawn in 3D (by extrusion or its Z values) or
 * a per-feature filter (a Time-Slider window, an embed filter, a quick filter, or
 * the rule-based hide-unmatched filter) is active. Centroids carry their actual fixed radius or the
 * same validated proportional-size range used by the map, and arrows their
 * length for two values. Other generator types are represented by their
 * generated polygon fill.
 */
export function geometryGeneratorLegendParts(
  layer: GeoLibreLayer,
  options: GeometryGeneratorLegendOptions = {},
): GeometryGeneratorLegendParts | null {
  const generator = styleValue(layer.style, "geometryGenerator");
  const hasFeatureFilter =
    (Array.isArray(layer.timeFilter) && layer.timeFilter.length > 0) ||
    (Array.isArray(layer.embedFilter) && layer.embedFilter.length > 0) ||
    compileLayerFilters(layer) !== null ||
    ruleBasedVisibilityFilter(layer.style) !== null;
  const hasExternalNativeLayers =
    Array.isArray(layer.metadata.nativeLayerIds) && layer.metadata.nativeLayerIds.length > 0;
  const isVectorControlLayer =
    layer.metadata.sourceKind === "maplibre-gl-vector" &&
    typeof layer.metadata.customLayerType === "string";
  if (
    generator === "none" ||
    layer.type !== "geojson" ||
    !layer.geojson ||
    layer.metadata.externalDeckLayer === true ||
    hasExternalNativeLayers ||
    isVectorControlLayer ||
    layer.style.extrusionEnabled ||
    (layer.style.elevation3dEnabled && layerHasZCoordinates(layer)) ||
    hasFeatureFilter
  ) {
    return null;
  }

  // Ask the same cached derivation the renderer uses whether any companion
  // geometry exists. A non-empty source can still derive nothing, including a
  // zero-distance buffer, invalid/degenerate features, or a collection above
  // the synchronous safety cap. Buffers whose code is still loading are listed:
  // they are on their way to the map.
  const derived = generatedGeometryForStyle(layer.geojson, layer.style);
  if (
    !derived ||
    (derived.features.length === 0 && !awaitsGeometryBuffer(layer.style, layer.geojson))
  )
    return null;

  const label = options.labels?.[generator] ?? DEFAULT_GEOMETRY_GENERATOR_LEGEND_LABELS[generator];
  const formatValue = options.formatValue ?? formatStopValue;
  const arrows = valueArrowSettings(layer.style);
  if (arrows) {
    // Only the labels say what the lengths stand for, and `formatValue` may keep
    // just two decimals, which would turn 0.0012 into 0.
    const swatches = valueArrowSwatches(
      arrows,
      derived,
      (value) =>
        Math.abs(value) < 1
          ? value.toLocaleString(options.locale ?? "en", { maximumSignificantDigits: 3 })
          : formatValue(value),
      options.maxArrowLength,
    );
    if (swatches.length === 0) return null;
    return { label, shape: "square", fieldLabel: arrows.property, swatches };
  }

  const color = styleValue(layer.style, "geometryGeneratorFillColor") || NEUTRAL_SWATCH;
  if (generator !== "centroid") {
    return { label, shape: "square", swatches: [{ color, label }] };
  }

  const range = generatorSizeRange(layer.style);
  if (!range) {
    return {
      label,
      shape: "circle",
      swatches: [
        {
          color,
          label,
          size: Math.max(1, styleValue(layer.style, "geometryGeneratorCircleRadius")),
        },
      ],
    };
  }

  return {
    label,
    shape: "circle",
    fieldLabel: range.property,
    swatches: [0, 0.5, 1].map((ratio) => ({
      color,
      label: formatValue(lerp(range.minValue, range.maxValue, ratio)),
      size: lerp(range.minRadius, range.maxRadius, ratio),
    })),
  };
}

/**
 * Rows for arrows sized by a value: the longest arrow and one half as long, for
 * each sign the map draws. Values past the scale are drawn at full length, which
 * the longest arrow's label then says.
 */
function valueArrowSwatches(
  settings: ValueArrowSettings,
  points: FeatureCollection,
  formatValue: (value: number) => string,
  maxArrowLength?: number,
): LegendSwatch[] {
  const maxLength =
    maxArrowLength !== undefined
      ? Math.min(settings.maxLength, maxArrowLength)
      : settings.maxLength;
  const values = points.features
    .map((point) => point.properties?.[VALUE_ARROW_VALUE_PROPERTY] as number)
    .filter((value) => valueArrowStep(settings, value) > 0);
  const row = (sign: 1 | -1, share: number): LegendSwatch => {
    const length = maxLength * share;
    const value = sign * settings.maxValue * share;
    const color = sign > 0 ? settings.positiveColor : settings.negativeColor;
    // Bearings differ from feature to feature, so those arrows lie along the row.
    const rotation =
      settings.direction === "bearing" ? sign * 90 : valueArrowRotation(settings, sign);
    const capped = share === 1 && values.some((other) => other * sign > settings.maxValue);
    return {
      color,
      label: `${capped ? (sign > 0 ? "≥ " : "≤ ") : ""}${formatValue(value)}`,
      marker: {
        shape: "custom",
        color,
        svg: valueArrowSvg(length, settings.width, color, rotation),
      },
      // Half the image's side.
      size: length / 2 + VALUE_ARROW_EDGE,
    };
  };
  return [
    ...(values.some((value) => value > 0) ? [row(1, 1), row(1, 0.5)] : []),
    ...(values.some((value) => value < 0) ? [row(-1, 0.5), row(-1, 1)] : []),
  ];
}

/**
 * Whether a layer is rendered through the vector styling pipeline (a colored
 * fill/line/circle the legend can represent). MBTiles can carry vector or
 * raster tiles; the app renders it as vector unless its metadata or source says
 * raster (mirrors layer-sync), so a missing or legacy tileType is treated as
 * vector here too. Shared with the on-map auto legend.
 */
export function isVectorStyledLayer(layer: GeoLibreLayer): boolean {
  return (
    VECTOR_TYPES.has(layer.type) ||
    (layer.type === "mbtiles" &&
      layer.metadata.tileType !== "raster" &&
      layer.source.type !== "raster")
  );
}

/**
 * The primary legend swatch for a single-symbol point layer that renders a
 * marker icon, carrying the marker so the legend draws the actual shape / SVG
 * instead of a plain fill square. Mirrors `prepareMarker` (`@geolibre/map`):
 * enabled only when `markerEnabled` is on, and a `"custom"` marker with no SVG
 * markup falls through (returns null) to the plain fill swatch. Returns null
 * for layers with no marker, so the caller keeps the existing fill swatch.
 */
export function pointMarkerSwatch(style: LayerStyle): LegendSwatch | null {
  if (styleValue(style, "markerEnabled") !== true) return null;
  // Mirror the map (layer-sync gates the marker overlay on the "single" point
  // renderer): cluster/heatmap draw clustered circles or a density surface with
  // no individual markers, so the legend must not advertise a marker the map
  // isn't drawing. Sibling guard to diagramsSuppressedByPointRenderer.
  if (styleValue(style, "pointRenderer") !== "single") return null;
  const shape = styleValue(style, "markerShape") as MarkerShape;
  const color = normalizeHexColor(styleValue(style, "markerColor")) ?? "#3b82f6";
  if (shape === "custom") {
    const svg = styleValue(style, "markerSvg").trim();
    if (!svg) return null;
    const marker: LegendMarker = { shape, color, svg };
    return { color, marker };
  }
  const marker: LegendMarker = { shape, color };
  return { color, marker };
}

/** Stable key for an individual class swatch within an entry. */
function swatchKey(layerId: string, index: number): string {
  return `${layerId}::${index}`;
}

/**
 * The on-map Legend panel's override key for a row. A copy of `legendRowKey`
 * in `auto-legend.ts`, which imports this module (so importing it back would
 * be circular); `tests/print-legend.test.ts` asserts the two agree.
 */
export function panelLegendRowKey(entryId: string, index: number): string {
  return `${entryId}::p:${index}`;
}

/**
 * The class label to print by default: the name the class was given in the
 * on-map Legend panel, else the derived label. Print-layout overrides still win
 * over it. A layer with a hand-authored panel entry is skipped, since its panel
 * rows are the custom items rather than the derived classes.
 */
function swatchDefaultLabel(entryId: string, swatch: LegendSwatch, config: LegendConfig): string {
  const fallback = swatch.label ?? "";
  if (swatch.panelRowIndex === undefined || config.customEntries?.[entryId]) return fallback;
  const panelOverride = config.overrides[panelLegendRowKey(entryId, swatch.panelRowIndex)];
  return renderedLabel(panelOverride?.label, fallback);
}

/**
 * The label to render for an item: the override trimmed of surrounding
 * whitespace when it has visible content, otherwise the fallback. Trimming here
 * (rather than when storing) keeps the editor input free to accept spaces while
 * the canvas export never shows stray leading/trailing whitespace.
 */
function renderedLabel(label: string | undefined, fallback: string): string {
  const trimmed = label?.trim();
  return trimmed ? trimmed : fallback;
}

/**
 * Whether an override carries a non-blank label. Mirrors {@link renderedLabel}'s
 * blank test so the editor and the rendered legend agree on when an override is
 * in effect.
 */
function hasLabelOverride(label: string | undefined): boolean {
  return label !== undefined && label.trim() !== "";
}

/**
 * Reorder base legend entries to follow {@link LegendConfig.order} (top-first).
 * Layers absent from `order` keep their default position after the listed ones.
 */
function orderEntries(entries: LegendEntry[], order: string[]): LegendEntry[] {
  if (order.length === 0) return entries;
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const seen = new Set<string>();
  const ordered: LegendEntry[] = [];
  for (const id of order) {
    const entry = byId.get(id);
    if (entry && !seen.has(id)) {
      ordered.push(entry);
      seen.add(id);
    }
  }
  for (const entry of entries) {
    if (!seen.has(entry.id)) ordered.push(entry);
  }
  return ordered;
}

/**
 * Apply a user {@link LegendConfig} to the auto-built legend, producing the
 * final entries to render: ordered, with renamed labels and hidden items
 * removed. Entries whose every swatch is hidden are dropped entirely.
 *
 * @param base - Auto-generated entries from {@link buildLegend}.
 * @param config - User customizations from the project.
 * @returns Render-ready legend entries.
 */
export function applyLegendConfig(base: LegendEntry[], config: LegendConfig): LegendEntry[] {
  const ordered = orderEntries(base, config.order);
  const result: LegendEntry[] = [];
  for (const entry of ordered) {
    const entryOverride = config.overrides[entry.id];
    if (entryOverride?.hidden) continue;
    const name = renderedLabel(entryOverride?.label, entry.name);

    if (entry.swatches.length <= 1) {
      result.push({ id: entry.id, name, swatches: entry.swatches });
      continue;
    }

    const swatches: LegendSwatch[] = [];
    entry.swatches.forEach((swatch, index) => {
      const override = config.overrides[swatchKey(entry.id, index)];
      if (override?.hidden) return;
      const defaultLabel = swatchDefaultLabel(entry.id, swatch, config);
      swatches.push({
        color: swatch.color,
        label: hasLabelOverride(override?.label)
          ? renderedLabel(override?.label, defaultLabel)
          : swatch.label === undefined && defaultLabel === ""
            ? undefined
            : defaultLabel,
        // Preserve the marker so a point layer with both a marker icon and
        // diagram symbology (a multi-swatch entry: [marker primary, ...diagrams])
        // still draws its marker rather than regressing to a color square.
        marker: swatch.marker,
        // Preserve proportional-symbol sizes so a customized size-ramp entry
        // still draws graduated circles in the print layout.
        size: swatch.size,
        // Preserve geometry-generator identity so arrow swatches keep scaling
        // apart from the layer's own proportional symbols in drawLegend.
        ...(swatch.generated ? { generated: true } : {}),
      });
    });
    // Every class hidden: drop the whole entry rather than render an empty box.
    if (swatches.length === 0) continue;
    result.push({ id: entry.id, name, swatches });
  }
  return result;
}

/**
 * Return a copy of `config` with `key`'s override replaced by `next`, pruning
 * the entry when it carries neither a label nor a hidden flag so the persisted
 * config stays minimal.
 */
function withOverride(config: LegendConfig, key: string, next: LegendItemOverride): LegendConfig {
  const overrides = { ...config.overrides };
  if (next.label === undefined && !next.hidden) {
    delete overrides[key];
  } else {
    overrides[key] = next;
  }
  return { ...config, overrides };
}

/**
 * Set (or clear) the user label for a legend item. A blank label or one equal
 * to the auto-generated default clears the override so the default flows through
 * later (e.g. after the source layer is renamed).
 */
export function setLegendItemLabel(
  config: LegendConfig,
  key: string,
  label: string,
  defaultLabel: string,
): LegendConfig {
  const current = config.overrides[key] ?? {};
  const trimmed = label.trim();
  const nextLabel = trimmed === "" || trimmed === defaultLabel.trim() ? undefined : label;
  return withOverride(config, key, { ...current, label: nextLabel });
}

/** Toggle whether a legend item is hidden from the rendered legend. */
export function toggleLegendItemHidden(config: LegendConfig, key: string): LegendConfig {
  const current = config.overrides[key] ?? {};
  const hidden = !current.hidden;
  return withOverride(config, key, {
    label: current.label,
    hidden: hidden ? true : undefined,
  });
}

/**
 * Move a top-level entry up or down within the current order. `entryIdsInOrder`
 * is the full ordered list of entry layer ids, so the persisted order stays
 * complete even when the user had not reordered anything before.
 */
export function reorderLegendEntry(
  config: LegendConfig,
  entryIdsInOrder: string[],
  layerId: string,
  direction: "up" | "down",
): LegendConfig {
  const ids = [...entryIdsInOrder];
  const i = ids.indexOf(layerId);
  if (i < 0) return config;
  const j = direction === "up" ? i - 1 : i + 1;
  if (j < 0 || j >= ids.length) return config;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  return { ...config, order: ids };
}

/** A flattened, editable legend row surfaced in the Print Layout legend editor. */
export interface LegendEditorRow {
  /** Stable override key (layer id for an entry, `${layerId}::${i}` for a class). */
  key: string;
  /** The owning layer's id (shared by an entry and its class rows). */
  layerId: string;
  /** Class rows are indented under their layer entry. */
  kind: "entry" | "class";
  /** Swatch color, when the row has one (entries always do; class rows do too). */
  color?: string;
  /** Point marker for a single-symbol entry row, so the editor previews it. */
  marker?: LegendMarker;
  /** The auto-generated label. */
  defaultLabel: string;
  /** Effective label after applying any override. */
  label: string;
  /** Whether the row is currently hidden from the rendered legend. */
  hidden: boolean;
  /** True when this row can be moved up/down (top-level entries only). */
  reorderable: boolean;
}

/**
 * Flatten the auto-built legend into editor rows in the user's current order,
 * with overrides applied for display. Hidden rows are included (the editor shows
 * them dimmed) so the user can unhide them.
 *
 * @param base - Auto-generated entries from {@link buildLegend}.
 * @param config - User customizations from the project.
 * @returns One row per legend entry, with class rows following multi-class entries.
 */
export function legendEditorRows(base: LegendEntry[], config: LegendConfig): LegendEditorRow[] {
  const ordered = orderEntries(base, config.order);
  const rows: LegendEditorRow[] = [];
  for (const entry of ordered) {
    const entryOverride = config.overrides[entry.id];
    const single = entry.swatches.length <= 1;
    rows.push({
      key: entry.id,
      layerId: entry.id,
      kind: "entry",
      color: single ? entry.swatches[0]?.color : undefined,
      marker: single ? entry.swatches[0]?.marker : undefined,
      defaultLabel: entry.name,
      // Show the raw override (so the input can hold spaces mid-edit) but fall
      // back to the default when it is blank, matching what applyLegendConfig
      // renders.
      label: hasLabelOverride(entryOverride?.label) ? (entryOverride?.label as string) : entry.name,
      hidden: Boolean(entryOverride?.hidden),
      reorderable: true,
    });
    if (single) continue;
    entry.swatches.forEach((swatch, index) => {
      const key = swatchKey(entry.id, index);
      const override = config.overrides[key];
      const defaultLabel = swatchDefaultLabel(entry.id, swatch, config);
      rows.push({
        key,
        layerId: entry.id,
        kind: "class",
        color: swatch.color,
        marker: swatch.marker,
        defaultLabel,
        label: hasLabelOverride(override?.label) ? (override?.label as string) : defaultLabel,
        hidden: Boolean(override?.hidden),
        reorderable: false,
      });
    });
  }
  return rows;
}

/**
 * Legend swatches for a layer's diagram symbology: one per charted attribute,
 * labeled with the attribute name. Empty whenever the deck overlay would not
 * draw diagrams for the layer (no in-memory GeoJSON, a deck-viz dataset
 * layer, diagrams off, or a point-only layer whose heatmap/cluster renderer
 * suppresses them), matching isDiagramLayer's gate so the legend never lists
 * charts that are not on the map. Shared with the on-map auto legend.
 */
export function diagramSwatches(
  layer: Pick<GeoLibreLayer, "type" | "geojson" | "style" | "metadata">,
): { color: string; label: string }[] {
  if (
    !layer.geojson ||
    layer.type === "deckgl-viz" ||
    layer.metadata.externalDeckLayer === true ||
    styleValue(layer.style, "diagramType") === "none" ||
    diagramsSuppressedByPointRenderer(layer.geojson, layer.style)
  ) {
    return [];
  }
  return styleValue(layer.style, "diagramFields")
    .filter((field) => field.property !== "")
    .map((field) => ({ color: field.color, label: field.property }));
}

/**
 * Rule-based renderer swatches: one per drawable rule (disabled rules and
 * group rules are resolved away by {@link effectiveVectorRules}, mirroring the
 * live map), plus the catch-all else rule when it has a valid color. Labels
 * fall back to the rule's filter text so unlabeled rules stay identifiable.
 */
function ruleSwatches(layer: GeoLibreLayer): (LegendSwatch & { label: string })[] {
  const { rules, elseRule } = effectiveVectorRules(layer.style);
  const indices = sampleEvenly(
    rules.map((_, index) => index),
    Math.min(rules.length, MAX_RAMP_SWATCHES),
  );
  const swatches = withPanelRowIndices(
    indices.map((index) => ({
      color: rules[index].color,
      label: rules[index].label || JSON.stringify(rules[index].filter),
    })),
    indices,
  );
  if (elseRule && isHexColor(elseRule.color)) {
    // The on-map legend appends the else rule after its (capped) rule rows.
    swatches.push({
      color: elseRule.color,
      label: elseRule.label || "Other",
      // The panel appends its else row after the capped rule rows.
      panelRowIndex: Math.min(rules.length, MAX_CATEGORY_SWATCHES),
    });
  }
  return swatches;
}

/**
 * Tag class swatches with the on-map Legend panel row each one mirrors. Rows
 * past the panel's cap ({@link MAX_CATEGORY_SWATCHES}, the same value as its
 * `MAX_LEGEND_ROWS`) do not exist there, so they stay untagged.
 */
function withPanelRowIndices<T extends { color: string; label: string }>(
  swatches: T[],
  indices: number[],
): (T & { panelRowIndex?: number })[] {
  return swatches.map((swatch, position) => {
    const index = indices[position];
    return index !== undefined && index < MAX_CATEGORY_SWATCHES
      ? { ...swatch, panelRowIndex: index }
      : swatch;
  });
}

function rampSwatches(
  stops: VectorStyleStop[],
  mode: "graduated" | "categorized",
): { color: string; label: string }[] {
  return stops.map((stop) => ({
    color: stop.color,
    // A class label set in the Style panel wins, as on the map's own legend.
    label:
      stop.label?.trim() ||
      (mode === "graduated" ? `≥ ${formatStopValue(stop.value)}` : formatStopValue(stop.value)),
  }));
}

/**
 * The geometry the legend should represent this layer as, from its metadata
 * when present and otherwise sniffed from the loaded features. `null` means
 * "unknown" — no metadata and nothing conclusive in the sample — which callers
 * treat permissively (a tiled layer whose features have not loaded yet).
 */
function legendGeometryKind(layer: GeoLibreLayer): "point" | "line" | "polygon" | null {
  const geometryType =
    typeof layer.metadata?.geometryType === "string" ? layer.metadata.geometryType : null;
  if (geometryType === "point" || geometryType === "line" || geometryType === "polygon") {
    return geometryType;
  }

  const features = layer.geojson?.features;
  if (!features || features.length === 0) return null;
  for (const feature of features.slice(0, 200)) {
    const type = feature.geometry?.type ?? "";
    if (type === "Point" || type === "MultiPoint") return "point";
    if (type === "LineString" || type === "MultiLineString") return "line";
    if (type === "Polygon" || type === "MultiPolygon") return "polygon";
  }
  return null;
}

/**
 * Whether the map would size this layer's symbols (circles / line strokes).
 * Polygon fills ignore proportional sizing, matching the on-map auto-legend.
 */
function layerSupportsProportionalLegend(layer: GeoLibreLayer): boolean {
  return legendGeometryKind(layer) !== "polygon";
}

function lerp(from: number, to: number, ratio: number): number {
  return from + (to - from) * ratio;
}

/**
 * Proportional-symbol size rows: min / middle / max symbol sizes with their
 * data values, mirroring the interpolate the map renders and the on-map legend.
 */
function proportionalSizeSwatches(
  range: ProportionalSizeRange,
  color: string,
  /** The layer's point marker, so the ramp shows the symbol the map draws. */
  marker?: LegendMarker,
): LegendSwatch[] {
  return [0, 0.5, 1].map((ratio) => ({
    color,
    label: formatStopValue(lerp(range.minValue, range.maxValue, ratio)),
    size: lerp(range.minRadius, range.maxRadius, ratio),
    ...(marker ? { marker } : {}),
  }));
}

/**
 * Size each graduated class swatch at the symbol the map draws for that class
 * (midpoint of the class range, or the lower bound for the open-ended top
 * class). Applied when color and size read the same field.
 */
function sizeClassSwatches(
  swatches: { color: string; label: string }[],
  stops: VectorStyleStop[],
  range: ProportionalSizeRange,
  /** The layer's point marker, so the ramp shows the symbol the map draws. */
  marker?: LegendMarker,
): LegendSwatch[] {
  return swatches.map((swatch, index) => {
    const from = Number(stops[index]?.value);
    const to = Number(stops[index + 1]?.value);
    const representative = Number.isFinite(to) ? (from + to) / 2 : from;
    if (!Number.isFinite(representative)) return swatch;
    const ratio = (representative - range.minValue) / (range.maxValue - range.minValue);
    return {
      ...swatch,
      size: lerp(range.minRadius, range.maxRadius, Math.min(1, Math.max(0, ratio))),
      ...(marker ? { marker } : {}),
    };
  });
}

/** Fill color for a standalone size ramp appended after class rows. */
function sizeRampColor(classSwatches: { color: string }[], style: LayerStyle): string {
  if (classSwatches.length > 0) {
    return classSwatches[Math.floor(classSwatches.length / 2)]!.color;
  }
  return styleValue(style, "fillColor") || NEUTRAL_SWATCH;
}

function sampleEvenly<T>(items: T[], count: number): T[] {
  // count <= 1 would divide by zero below; return the available slice instead.
  if (items.length <= count || count <= 1) return items.slice(0, count);
  const out: T[] = [];
  for (let i = 0; i < count; i++) {
    out.push(items[Math.round((i * (items.length - 1)) / (count - 1))]);
  }
  return out;
}

function formatStopValue(value: unknown): string {
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : value.toFixed(2);
  }
  return String(value ?? "");
}

import {
  applyGroupEffects,
  effectiveVectorRules,
  heatmapRampColors,
  isHexColor,
  parseHexColorList,
  rgbToHex,
  styleValue,
  VECTOR_COLOR_RAMPS,
  type GeoLibreLayer,
  type GeoLibreProject,
  type LegendConfig,
  type LegendCustomEntry,
  type LegendCustomShape,
  type VectorStyleStop,
} from "@geolibre/core";
import { detectGeometryProfile } from "@geolibre/map/headless";
import { ChevronDown, ChevronUp, createElement, X } from "lucide";
import { colormapLut } from "./cog-preview";
import { previewI18n } from "./preview-i18n";
import { classifyPreviewLayer } from "./unsupported-content";

const t = previewI18n.getFixedT(null, "translation", "mcpPreview.legend");

const NEUTRAL_COLOR = "#94a3b8";
const GRAYSCALE_RAMP = ["#1f2937", "#9ca3af", "#f9fafb"];
const MAX_LEGEND_ITEMS = 60;
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNC_COLOR_RE = /^(?:rgb|hsl)a?\(\s*[0-9.,%\s/+-]+\)$/i;
const CSS_NAMED_COLORS = new Set([
  "aliceblue",
  "antiquewhite",
  "aqua",
  "aquamarine",
  "azure",
  "beige",
  "bisque",
  "black",
  "blanchedalmond",
  "blue",
  "blueviolet",
  "brown",
  "burlywood",
  "cadetblue",
  "chartreuse",
  "chocolate",
  "coral",
  "cornflowerblue",
  "cornsilk",
  "crimson",
  "cyan",
  "darkblue",
  "darkcyan",
  "darkgoldenrod",
  "darkgray",
  "darkgreen",
  "darkgrey",
  "darkkhaki",
  "darkmagenta",
  "darkolivegreen",
  "darkorange",
  "darkorchid",
  "darkred",
  "darksalmon",
  "darkseagreen",
  "darkslateblue",
  "darkslategray",
  "darkslategrey",
  "darkturquoise",
  "darkviolet",
  "deeppink",
  "deepskyblue",
  "dimgray",
  "dimgrey",
  "dodgerblue",
  "firebrick",
  "floralwhite",
  "forestgreen",
  "fuchsia",
  "gainsboro",
  "ghostwhite",
  "gold",
  "goldenrod",
  "gray",
  "green",
  "greenyellow",
  "grey",
  "honeydew",
  "hotpink",
  "indianred",
  "indigo",
  "ivory",
  "khaki",
  "lavender",
  "lavenderblush",
  "lawngreen",
  "lemonchiffon",
  "lightblue",
  "lightcoral",
  "lightcyan",
  "lightgoldenrodyellow",
  "lightgray",
  "lightgreen",
  "lightgrey",
  "lightpink",
  "lightsalmon",
  "lightseagreen",
  "lightskyblue",
  "lightslategray",
  "lightslategrey",
  "lightsteelblue",
  "lightyellow",
  "lime",
  "limegreen",
  "linen",
  "magenta",
  "maroon",
  "mediumaquamarine",
  "mediumblue",
  "mediumorchid",
  "mediumpurple",
  "mediumseagreen",
  "mediumslateblue",
  "mediumspringgreen",
  "mediumturquoise",
  "mediumvioletred",
  "midnightblue",
  "mintcream",
  "mistyrose",
  "moccasin",
  "navajowhite",
  "navy",
  "oldlace",
  "olive",
  "olivedrab",
  "orange",
  "orangered",
  "orchid",
  "palegoldenrod",
  "palegreen",
  "paleturquoise",
  "palevioletred",
  "papayawhip",
  "peachpuff",
  "peru",
  "pink",
  "plum",
  "powderblue",
  "purple",
  "rebeccapurple",
  "red",
  "rosybrown",
  "royalblue",
  "saddlebrown",
  "salmon",
  "sandybrown",
  "seagreen",
  "seashell",
  "sienna",
  "silver",
  "skyblue",
  "slateblue",
  "slategray",
  "slategrey",
  "snow",
  "springgreen",
  "steelblue",
  "tan",
  "teal",
  "thistle",
  "tomato",
  "transparent",
  "turquoise",
  "violet",
  "wheat",
  "white",
  "whitesmoke",
  "yellow",
  "yellowgreen",
]);

export interface PreviewLegendSwatchItem {
  label: string;
  color: string;
  shape: LegendCustomShape;
}

export interface PreviewLegendGradient {
  colors: string[];
  minLabel: string;
  maxLabel: string;
}

export interface PreviewLegendSection {
  id: string;
  title: string;
  fieldLabel?: string;
  headerSwatch?: { color: string; shape: LegendCustomShape };
  items: PreviewLegendSwatchItem[];
  gradient?: PreviewLegendGradient;
  opacity: number;
  /** When true, omit the per-layer heading (used when `groupByLayer` is false). */
  hideHeading?: boolean;
}

export interface PreviewColorbarEntry {
  id: string;
  label: string;
  units: string;
  vmin: number;
  vmax: number;
  minText: string;
  midText: string;
  maxText: string;
  colors: string[];
  orientation: "horizontal" | "vertical";
}

export interface PreviewLegendModel {
  title: string;
  groupByLayer: boolean;
  sections: PreviewLegendSection[];
  colorbars: PreviewColorbarEntry[];
  /** True when the project explicitly authored a legend or colorbar. */
  hasExplicitContent: boolean;
  /** True when there is at least one legend section or colorbar to display. */
  hasContent: boolean;
  /** True when the saved legend asked to start collapsed. */
  defaultCollapsed: boolean;
}

/** Validate a CSS color token before writing it to inline styles. */
export function sanitizeCssColor(value: unknown, fallback = NEUTRAL_COLOR): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  if (HEX_COLOR_RE.test(trimmed)) return trimmed;
  if (CSS_NAMED_COLORS.has(trimmed.toLowerCase())) return trimmed;
  if (FUNC_COLOR_RE.test(trimmed)) {
    if (typeof CSS !== "undefined" && typeof CSS.supports === "function") {
      return CSS.supports("color", trimmed) ? trimmed : fallback;
    }
    return trimmed;
  }
  return fallback;
}

function normalizeShape(value: unknown): LegendCustomShape {
  return value === "circle" || value === "line" ? value : "square";
}

/** Format a legend numeric bound compactly in the active locale. */
export function formatLegendNumber(value: number, locale?: string): string {
  if (!Number.isFinite(value)) return "";
  const abs = Math.abs(value);
  const roundedThousands = Math.round(abs / 100) / 10;
  const oneDigit = { minimumFractionDigits: 1, maximumFractionDigits: 1 } as const;
  if (roundedThousands >= 1_000) return `${(value / 1_000_000).toLocaleString(locale, oneDigit)}M`;
  if (abs >= 10_000) return `${(value / 1_000).toLocaleString(locale, oneDigit)}K`;
  if (Number.isInteger(value)) return value.toLocaleString(locale);
  return value.toLocaleString(locale, { maximumFractionDigits: 2 });
}

/**
 * Format two numeric bounds so distinct values never collapse onto identical
 * compact labels (for example 10001 and 10002 both rounding to "10.0K").
 */
export function formatDistinctLegendPair(
  low: number,
  high: number,
  locale?: string,
): [string, string] {
  const lowCompact = formatLegendNumber(low, locale);
  const highCompact = formatLegendNumber(high, locale);
  if (low === high || lowCompact !== highCompact) return [lowCompact, highCompact];
  for (const digits of [0, 2, 4, 6]) {
    const lowFull = low.toLocaleString(locale, { maximumFractionDigits: digits });
    const highFull = high.toLocaleString(locale, { maximumFractionDigits: digits });
    if (lowFull !== highFull) return [lowFull, highFull];
  }
  return [String(low), String(high)];
}

function sampleLut(lut: Uint8Array, steps = 8): string[] {
  const out: string[] = [];
  for (let index = 0; index < steps; index += 1) {
    const entry = Math.round((index / (steps - 1)) * 255) * 3;
    out.push(rgbToHex({ r: lut[entry], g: lut[entry + 1], b: lut[entry + 2] }));
  }
  return out;
}

/** Resolve a colormap name or custom color list into gradient stops. */
export function resolveColorbarColors(
  colormap: string,
  customColors?: string | readonly string[],
  mode: "named" | "custom" = "named",
  reversed = false,
): string[] {
  if (mode === "custom") {
    const parsed = Array.isArray(customColors)
      ? customColors.map((color) => sanitizeCssColor(color, "")).filter(Boolean)
      : typeof customColors === "string"
        ? parseHexColorList(customColors)
        : [];
    if (parsed.length >= 2) return reversed ? [...parsed].reverse() : parsed;
    if (typeof customColors === "string") {
      const fallbackTokens = customColors
        .split(/[\s,;]+/)
        .map((token) => sanitizeCssColor(token, ""))
        .filter(Boolean);
      if (fallbackTokens.length >= 2) {
        return reversed ? [...fallbackTokens].reverse() : fallbackTokens;
      }
    }
  }

  const rawName = colormap.trim();
  const hasSuffixReverse = rawName.toLowerCase().endsWith("_r");
  const baseKey = (hasSuffixReverse ? rawName.slice(0, -2) : rawName).toLowerCase();
  const shouldReverse = reversed !== hasSuffixReverse;

  const vectorRamp = VECTOR_COLOR_RAMPS.find((ramp) => ramp.value.toLowerCase() === baseKey);
  if (vectorRamp && vectorRamp.colors.length >= 2) {
    const colors = [...vectorRamp.colors];
    return shouldReverse ? colors.reverse() : colors;
  }

  const lut = colormapLut(rawName);
  if (lut) {
    const sampled = sampleLut(lut, 8);
    return reversed ? sampled.reverse() : sampled;
  }

  return shouldReverse ? [...GRAYSCALE_RAMP].reverse() : [...GRAYSCALE_RAMP];
}

function layerDefaultShape(layer: GeoLibreLayer): LegendCustomShape {
  if (layer.type === "geojson" && layer.geojson) {
    const profile = detectGeometryProfile(layer.geojson);
    if (profile.hasPolygon) return "square";
    if (profile.hasLine) return "line";
    if (profile.hasPoint) return "circle";
  }
  return "square";
}

function rangeLabel(bounds: number[], index: number, locale?: string): string {
  if (index >= bounds.length - 1) return `>= ${formatLegendNumber(bounds[index], locale)}`;
  const [from, to] = formatDistinctLegendPair(bounds[index], bounds[index + 1], locale);
  return `${from} - ${to}`;
}

function buildStopItems(
  stops: readonly VectorStyleStop[],
  mode: "graduated" | "categorized",
  shape: LegendCustomShape,
  locale?: string,
): PreviewLegendSwatchItem[] {
  const limited = stops.slice(0, MAX_LEGEND_ITEMS);
  if (mode === "categorized") {
    return limited.map((stop) => ({
      label: stop.label?.trim() || String(stop.value ?? ""),
      color: sanitizeCssColor(stop.color),
      shape,
    }));
  }
  // Keep one extra stop beyond the display cap so the last shown row keeps its
  // real upper bound instead of turning into an open-ended `>=` range.
  const bounds = stops.slice(0, MAX_LEGEND_ITEMS + 1).map((stop) => Number(stop.value));
  return limited.map((stop, index) => ({
    label: stop.label?.trim() || rangeLabel(bounds, index, locale),
    color: sanitizeCssColor(stop.color),
    shape,
  }));
}

function deriveLayerLegendSection(
  layer: GeoLibreLayer,
  customEntry: LegendCustomEntry | undefined,
  config: LegendConfig | undefined,
  locale?: string,
): PreviewLegendSection | null {
  const entryOverride = config?.overrides?.[layer.id];
  if (entryOverride?.hidden) return null;

  const shape = layerDefaultShape(layer);
  const opacity = Math.min(1, Math.max(0.2, typeof layer.opacity === "number" ? layer.opacity : 1));
  const defaultTitle = customEntry?.title?.trim() || layer.name;
  const title = entryOverride?.label?.trim() || defaultTitle;
  const groupByLayer = config?.groupByLayer !== false;

  if (customEntry && Array.isArray(customEntry.items) && customEntry.items.length > 0) {
    const items = customEntry.items
      .slice(0, MAX_LEGEND_ITEMS)
      .map((item, index) => {
        const rowOverride = config?.overrides?.[`${layer.id}::p:${index}`];
        if (rowOverride?.hidden) return null;
        return {
          label: rowOverride?.label?.trim() || item.label,
          color: sanitizeCssColor(item.color),
          shape: normalizeShape(item.shape),
        };
      })
      .filter((item): item is PreviewLegendSwatchItem => item !== null);
    if (items.length === 0) return null;
    return {
      id: layer.id,
      title,
      items,
      opacity: 1,
      hideHeading: !groupByLayer,
    };
  }

  // Raster / COG single-band colormap gradient.
  if (layer.type === "cog" || layer.type === "raster") {
    const rawState = layer.metadata?.rasterState;
    if (rawState && typeof rawState === "object" && !Array.isArray(rawState)) {
      const state = rawState as Record<string, unknown>;
      const mode = state.mode === "rgb" ? "rgb" : "single";
      const colormap = typeof state.colormap === "string" ? state.colormap : "";
      const reversed = state.reversed === true;
      if (mode === "single" && colormap && colormap !== "palette") {
        const firstRescale = Array.isArray(state.rescale) ? state.rescale[0] : null;
        const hasRescale =
          Array.isArray(firstRescale) &&
          firstRescale.length >= 2 &&
          Number.isFinite(firstRescale[0]) &&
          Number.isFinite(firstRescale[1]);
        const colors = resolveColorbarColors(colormap, undefined, "named", reversed);
        const [minLabel, maxLabel] = hasRescale
          ? formatDistinctLegendPair(Number(firstRescale[0]), Number(firstRescale[1]), locale)
          : [t("low"), t("high")];
        return {
          id: layer.id,
          title,
          items: [],
          gradient: {
            colors,
            minLabel,
            maxLabel,
          },
          opacity,
        };
      }
    }
    return null;
  }

  if (layer.type !== "geojson" && layer.type !== "vector-tiles" && layer.type !== "pmtiles") {
    return null;
  }

  const style = layer.style;
  if (style.pointRenderer === "heatmap") {
    const ramp = [...heatmapRampColors(style)];
    return {
      id: layer.id,
      title,
      items: [],
      gradient: {
        colors: ramp.length >= 2 ? ramp : resolveColorbarColors("inferno"),
        minLabel: t("low"),
        maxLabel: t("high"),
      },
      opacity,
    };
  }

  if (
    (style.vectorStyleMode === "graduated" || style.vectorStyleMode === "categorized") &&
    Array.isArray(style.vectorStyleStops) &&
    style.vectorStyleStops.length > 0
  ) {
    const rawItems = buildStopItems(style.vectorStyleStops, style.vectorStyleMode, shape, locale);
    const items = rawItems
      .map((item, index) => {
        const rowOverride = config?.overrides?.[`${layer.id}::p:${index}`];
        if (rowOverride?.hidden) return null;
        return {
          ...item,
          label: rowOverride?.label?.trim() || item.label,
        };
      })
      .filter((item): item is PreviewLegendSwatchItem => item !== null);
    if (items.length === 0) return null;
    return {
      id: layer.id,
      title,
      fieldLabel: groupByLayer ? style.vectorStyleProperty?.trim() || undefined : undefined,
      items,
      opacity,
      hideHeading: !groupByLayer,
    };
  }

  if (style.vectorStyleMode === "rule-based") {
    const { rules, elseRule } = effectiveVectorRules(style);
    const items: PreviewLegendSwatchItem[] = rules.slice(0, MAX_LEGEND_ITEMS).map((rule) => ({
      label: rule.label || JSON.stringify(rule.filter),
      color: sanitizeCssColor(rule.color),
      shape,
    }));
    if (elseRule && isHexColor(elseRule.color)) {
      items.push({
        label: elseRule.label || t("other"),
        color: sanitizeCssColor(elseRule.color),
        shape,
      });
    }
    if (items.length > 0) {
      return { id: layer.id, title, items, opacity, hideHeading: !groupByLayer };
    }
  }

  const fillColor = styleValue(style, "fillColor");
  const strokeColor = styleValue(style, "strokeColor");
  const primaryColor = shape === "line" ? strokeColor || fillColor : fillColor || strokeColor;
  return {
    id: layer.id,
    title,
    headerSwatch: {
      color: sanitizeCssColor(primaryColor),
      shape,
    },
    items: [],
    opacity,
  };
}

function readComponentsState(project: GeoLibreProject): Record<string, unknown> | null {
  const raw = project.plugins?.settings?.["maplibre-gl-components"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function extractComponentLegends(
  components: Record<string, unknown> | null,
): PreviewLegendSection[] {
  if (!components) return [];
  const legendState = components.legend;
  if (!legendState || typeof legendState !== "object" || Array.isArray(legendState)) return [];
  const state = legendState as Record<string, unknown>;
  if (state.visible === false) return [];

  const rawEntries = Array.isArray(state.legends)
    ? state.legends
    : Array.isArray(state.items)
      ? [state]
      : [];

  const sections: PreviewLegendSection[] = [];
  rawEntries.forEach((candidate, index) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return;
    const entry = candidate as Record<string, unknown>;
    if (!Array.isArray(entry.items)) return;
    const items: PreviewLegendSwatchItem[] = [];
    for (const rawItem of entry.items.slice(0, MAX_LEGEND_ITEMS)) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
      const item = rawItem as Record<string, unknown>;
      const label = typeof item.label === "string" ? item.label.trim() : "";
      if (!label) continue;
      items.push({
        label,
        color: sanitizeCssColor(item.color),
        shape: normalizeShape(item.shape),
      });
    }
    if (items.length === 0) return;
    const title =
      typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : t("title");
    sections.push({
      id: `component-legend-${index}`,
      title,
      items,
      opacity: 1,
    });
  });
  return sections;
}

function extractComponentColorbars(
  components: Record<string, unknown> | null,
  locale?: string,
): PreviewColorbarEntry[] {
  if (!components) return [];
  const colorbarState = components.colorbar;
  if (!colorbarState || typeof colorbarState !== "object" || Array.isArray(colorbarState)) {
    return [];
  }
  const state = colorbarState as Record<string, unknown>;
  if (state.visible === false) return [];

  const rawEntries = Array.isArray(state.colorbars)
    ? state.colorbars
    : typeof state.vmin === "number" && typeof state.vmax === "number"
      ? [state]
      : [];

  const entries: PreviewColorbarEntry[] = [];
  rawEntries.forEach((candidate, index) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return;
    const entry = candidate as Record<string, unknown>;
    const vmin = Number(entry.vmin);
    const vmax = Number(entry.vmax);
    if (!Number.isFinite(vmin) || !Number.isFinite(vmax)) return;
    const mode = entry.mode === "custom" ? "custom" : "named";
    const colormap = typeof entry.colormap === "string" ? entry.colormap : "viridis";
    const customColors =
      typeof entry.customColors === "string" || Array.isArray(entry.customColors)
        ? (entry.customColors as string | string[])
        : undefined;
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    const units = typeof entry.units === "string" ? entry.units.trim() : "";
    const orientation = entry.orientation === "vertical" ? "vertical" : "horizontal";
    const mid = (vmin + vmax) / 2;
    const [minFormatted, maxFormatted] = formatDistinctLegendPair(vmin, vmax, locale);
    const [, midFormatted] = formatDistinctLegendPair(vmin, mid, locale);
    const withUnits = (formatted: string) => (units ? `${formatted} ${units}` : formatted);
    entries.push({
      id: `component-colorbar-${index}`,
      label,
      units,
      vmin,
      vmax,
      minText: withUnits(minFormatted),
      midText: midFormatted,
      maxText: withUnits(maxFormatted),
      colors: resolveColorbarColors(colormap, customColors, mode),
      orientation,
    });
  });
  return entries;
}

function orderSections(
  sections: PreviewLegendSection[],
  order: readonly string[] | undefined,
): PreviewLegendSection[] {
  if (!order || order.length === 0) return sections;
  const byId = new Map(sections.map((section) => [section.id, section] as const));
  const seen = new Set<string>();
  const ordered: PreviewLegendSection[] = [];
  for (const id of order) {
    const match = byId.get(id);
    if (match && !seen.has(id)) {
      ordered.push(match);
      seen.add(id);
    }
  }
  for (const section of sections) {
    if (!seen.has(section.id)) ordered.push(section);
  }
  return ordered;
}

/** Build the combined legend and colorbar model for the current preview state. */
export function buildPreviewLegendModel(
  project: GeoLibreProject,
  visibilityById: ReadonlyMap<string, boolean>,
  locale?: string,
): PreviewLegendModel {
  const legendConfig = project.legend;
  const customEntries = legendConfig?.customEntries ?? {};
  const effectiveLayers = applyGroupEffects(project.layers, project.layerGroups ?? []);
  const layerIds = new Set(effectiveLayers.map((layer) => layer.id));

  const autoSections: PreviewLegendSection[] = [];
  for (const layer of [...effectiveLayers].reverse()) {
    const visible = visibilityById.has(layer.id)
      ? visibilityById.get(layer.id) === true
      : layer.visible;
    if (!visible) continue;
    if (classifyPreviewLayer(layer).kind === null && !customEntries[layer.id]) continue;
    const section = deriveLayerLegendSection(layer, customEntries[layer.id], legendConfig, locale);
    if (section) autoSections.push(section);
  }

  // Standalone custom sections from project.legend.customEntries.
  for (const [id, entry] of Object.entries(customEntries)) {
    if (layerIds.has(id)) continue;
    const override = legendConfig?.overrides?.[id];
    if (override?.hidden) continue;
    const items = (entry.items ?? [])
      .slice(0, MAX_LEGEND_ITEMS)
      .map((item, index) => {
        const rowOverride = legendConfig?.overrides?.[`${id}::p:${index}`];
        if (rowOverride?.hidden) return null;
        return {
          label: rowOverride?.label?.trim() || item.label,
          color: sanitizeCssColor(item.color),
          shape: normalizeShape(item.shape),
        };
      })
      .filter((item): item is PreviewLegendSwatchItem => item !== null);
    if (items.length === 0) continue;
    autoSections.push({
      id,
      title: override?.label?.trim() || entry.title?.trim() || t("title"),
      items,
      opacity: 1,
    });
  }

  const orderedAuto = orderSections(autoSections, legendConfig?.order);
  const components = readComponentsState(project);
  const componentLegends = extractComponentLegends(components);
  const colorbars = extractComponentColorbars(components, locale);
  const sections = [...componentLegends, ...orderedAuto];

  const hasExplicitContent = Boolean(
    legendConfig?.panelVisible ||
    Object.keys(customEntries).length > 0 ||
    componentLegends.length > 0 ||
    colorbars.length > 0,
  );

  return {
    title: legendConfig?.title?.trim() || t("title"),
    groupByLayer: legendConfig?.groupByLayer !== false,
    sections,
    colorbars,
    hasExplicitContent,
    hasContent: sections.length > 0 || colorbars.length > 0,
    defaultCollapsed: legendConfig?.panelCollapsed === true,
  };
}

export interface LegendPanelHandlers {
  onToggleCollapsed(): void;
  onClose(): void;
}

function createSwatchElement(
  color: string,
  shape: LegendCustomShape,
  opacity: number,
): HTMLElement {
  const swatch = document.createElement("span");
  swatch.className = `legend-swatch legend-swatch-${shape}`;
  swatch.setAttribute("aria-hidden", "true");
  swatch.style.backgroundColor = color;
  swatch.style.opacity = String(opacity);
  return swatch;
}

/** Render the collapsible Legend & Colorbar panel into `container`. */
export function renderLegendPanel(
  container: HTMLElement,
  model: PreviewLegendModel,
  collapsed: boolean,
  handlers: LegendPanelHandlers,
): void {
  container.replaceChildren();
  container.setAttribute("aria-label", model.title);
  container.classList.toggle("legend-panel-collapsed", collapsed);

  const header = document.createElement("div");
  header.className = "preview-panel-header";

  const heading = document.createElement("h2");
  heading.className = "preview-panel-title";
  heading.textContent = model.title;

  const actions = document.createElement("div");
  actions.className = "preview-panel-header-actions";

  const collapseBtn = document.createElement("button");
  collapseBtn.type = "button";
  collapseBtn.className = "preview-icon-btn";
  collapseBtn.dataset.legendAction = "collapse";
  collapseBtn.setAttribute("aria-expanded", String(!collapsed));
  collapseBtn.setAttribute("aria-label", collapsed ? t("expand") : t("collapse"));
  collapseBtn.title = collapsed ? t("expand") : t("collapse");
  collapseBtn.append(
    createElement(collapsed ? ChevronUp : ChevronDown, {
      width: 14,
      height: 14,
      "aria-hidden": "true",
    }),
  );
  collapseBtn.addEventListener("click", () => handlers.onToggleCollapsed());

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "preview-icon-btn";
  closeBtn.dataset.legendAction = "close";
  closeBtn.setAttribute("aria-label", t("close"));
  closeBtn.title = t("close");
  closeBtn.append(createElement(X, { width: 14, height: 14, "aria-hidden": "true" }));
  closeBtn.addEventListener("click", () => handlers.onClose());

  actions.append(collapseBtn, closeBtn);
  header.append(heading, actions);
  container.append(header);

  if (collapsed) return;

  const body = document.createElement("div");
  body.className = "preview-panel-body legend-body";

  if (!model.hasContent) {
    const empty = document.createElement("p");
    empty.className = "preview-panel-empty";
    empty.textContent = t("empty");
    body.append(empty);
    container.append(body);
    return;
  }

  // Render explicit colorbars first for immediate visual clarity.
  for (const colorbar of model.colorbars) {
    const isVertical = colorbar.orientation === "vertical";
    const block = document.createElement("div");
    block.className = isVertical
      ? "legend-section legend-colorbar legend-colorbar-vertical"
      : "legend-section legend-colorbar";
    block.dataset.colorbarId = colorbar.id;
    block.dataset.orientation = colorbar.orientation;

    const labelText = colorbar.label || t("colorbarDefaultLabel");
    if (colorbar.label) {
      const title = document.createElement("div");
      title.className = "legend-section-title";
      title.textContent = colorbar.label;
      block.append(title);
    }

    const bar = document.createElement("div");
    bar.className = isVertical
      ? "legend-gradient-bar legend-gradient-bar-vertical"
      : "legend-gradient-bar";
    bar.setAttribute("role", "img");
    bar.setAttribute(
      "aria-label",
      t("colorbarAria", {
        label: labelText,
        min: colorbar.minText,
        max: colorbar.maxText,
      }),
    );
    bar.style.background = isVertical
      ? `linear-gradient(to top, ${colorbar.colors.join(", ")})`
      : `linear-gradient(to right, ${colorbar.colors.join(", ")})`;

    const ticks = document.createElement("div");
    ticks.className = isVertical
      ? "legend-gradient-ticks legend-gradient-ticks-vertical"
      : "legend-gradient-ticks";
    const minEl = document.createElement("span");
    minEl.textContent = colorbar.minText;
    const midEl = document.createElement("span");
    midEl.className = "legend-gradient-mid";
    midEl.textContent = colorbar.midText;
    const maxEl = document.createElement("span");
    maxEl.textContent = colorbar.maxText;
    if (isVertical) {
      ticks.append(maxEl, midEl, minEl);
      const layout = document.createElement("div");
      layout.className = "legend-colorbar-vertical-body";
      layout.append(bar, ticks);
      block.append(layout);
    } else {
      ticks.append(minEl, midEl, maxEl);
      block.append(bar, ticks);
    }

    body.append(block);
  }

  for (const section of model.sections) {
    const block = document.createElement("div");
    block.className = section.hideHeading
      ? "legend-section legend-section-ungrouped"
      : "legend-section";
    block.dataset.legendSectionId = section.id;

    if (!section.hideHeading) {
      const titleRow = document.createElement("div");
      titleRow.className = "legend-section-header";
      if (section.headerSwatch) {
        titleRow.append(
          createSwatchElement(
            section.headerSwatch.color,
            section.headerSwatch.shape,
            section.opacity,
          ),
        );
      }
      const title = document.createElement("span");
      title.className = "legend-section-title";
      title.textContent = section.title;
      titleRow.append(title);
      block.append(titleRow);
    }

    if (section.fieldLabel) {
      const field = document.createElement("div");
      field.className = "legend-field-caption";
      field.textContent = section.fieldLabel;
      block.append(field);
    }

    if (section.gradient) {
      const bar = document.createElement("div");
      bar.className = "legend-gradient-bar";
      bar.setAttribute("role", "img");
      bar.setAttribute(
        "aria-label",
        t("colorbarAria", {
          label: section.title,
          min: section.gradient.minLabel,
          max: section.gradient.maxLabel,
        }),
      );
      bar.style.background = `linear-gradient(to right, ${section.gradient.colors.join(", ")})`;
      bar.style.opacity = String(section.opacity);

      const ticks = document.createElement("div");
      ticks.className = "legend-gradient-ticks";
      const minEl = document.createElement("span");
      minEl.textContent = section.gradient.minLabel;
      const maxEl = document.createElement("span");
      maxEl.textContent = section.gradient.maxLabel;
      ticks.append(minEl, maxEl);
      block.append(bar, ticks);
    }

    if (section.items.length > 0) {
      const list = document.createElement("ul");
      list.className = "legend-items";
      for (const item of section.items) {
        const li = document.createElement("li");
        li.className = "legend-item";
        li.append(createSwatchElement(item.color, item.shape, section.opacity));
        const label = document.createElement("span");
        label.className = "legend-item-label";
        label.textContent = item.label;
        li.append(label);
        list.append(li);
      }
      block.append(list);
    }

    body.append(block);
  }

  container.append(body);
}

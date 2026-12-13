import { DEFAULT_LAYER_STYLE, styleValue, type GeoLibreLayer } from "@geolibre/core";
import { previewI18n } from "./preview-i18n";
import type { PreviewRenderKind } from "./unsupported-content";

const t = previewI18n.getFixedT(null, "translation", "mcpPreview.layers");

export type LayerStyleEditMode = "vector" | "opacity" | null;

export interface LayerStyleDraft {
  opacity: number;
  fillColor?: string;
  /** Original saved fillColor when it is not a 3- or 6-digit hex (e.g. `#rrggbbaa`, `rgb(...)`). */
  rawFillColor?: string;
  fillOpacity?: number;
  strokeColor?: string;
  /** Original saved strokeColor when it is not a 3- or 6-digit hex. */
  rawStrokeColor?: string;
  strokeWidth?: number;
  strokeOpacity?: number;
  circleRadius?: number;
}

const RASTER_ONLY_TYPES = new Set<GeoLibreLayer["type"]>([
  "raster",
  "xyz",
  "wms",
  "wmts",
  "cog",
  "image",
]);

const VECTOR_STYLE_TYPES = new Set<GeoLibreLayer["type"]>([
  "geojson",
  "streaming",
  "vector-tiles",
  "flatgeobuf",
  "geoparquet",
  "duckdb-query",
]);

function isRasterPMTilesLayer(layer: GeoLibreLayer): boolean {
  const source = layer.source as Record<string, unknown> | undefined;
  return source?.type === "raster" || layer.metadata?.pmtilesType === "raster";
}

/** Determine whether a preview layer supports bounded style editing. */
export function getLayerStyleEditMode(
  layer: GeoLibreLayer,
  renderKind: PreviewRenderKind | null,
): LayerStyleEditMode {
  if (!renderKind) return null;
  if (renderKind === "arcgis-vector-tile") return null;
  if (renderKind === "arcgis-raster" || renderKind === "cog") return "opacity";
  if (renderKind === "arcgis-feature" || renderKind === "remote-geojson") return "vector";
  if (layer.type === "pmtiles") {
    return isRasterPMTilesLayer(layer) ? "opacity" : "vector";
  }
  if (RASTER_ONLY_TYPES.has(layer.type)) return "opacity";
  if (VECTOR_STYLE_TYPES.has(layer.type)) return "vector";
  return null;
}

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function round(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

const HEX_6_RE = /^#[0-9a-fA-F]{6}$/;
const HEX_3_RE = /^#[0-9a-fA-F]{3}$/;

/** Normalize a color string to 6-digit `#rrggbb` for `<input type="color">`. */
export function normalizeHexColor(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (HEX_6_RE.test(trimmed)) return trimmed.toLowerCase();
  if (HEX_3_RE.test(trimmed)) {
    const [, r, g, b] = trimmed;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return fallback;
}

function rawNonHexColor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || HEX_6_RE.test(trimmed) || HEX_3_RE.test(trimmed)) return undefined;
  return trimmed;
}

/** Read a layer's canonical style properties into a bounded editable draft. */
export function extractLayerStyleDraft(
  layer: GeoLibreLayer,
  mode: Exclude<LayerStyleEditMode, null>,
): LayerStyleDraft {
  const opacity = round(clamp(layer.opacity, 0, 1, 1), 2);
  if (mode === "opacity") {
    return { opacity };
  }
  const style = layer.style ?? DEFAULT_LAYER_STYLE;
  const rawFill = styleValue(style, "fillColor");
  const rawStroke = styleValue(style, "strokeColor");
  const rawFillColor = rawNonHexColor(rawFill);
  const rawStrokeColor = rawNonHexColor(rawStroke);
  return {
    opacity,
    fillColor: normalizeHexColor(rawFill, DEFAULT_LAYER_STYLE.fillColor),
    ...(rawFillColor !== undefined ? { rawFillColor } : {}),
    fillOpacity: round(
      clamp(Number(styleValue(style, "fillOpacity")), 0, 1, DEFAULT_LAYER_STYLE.fillOpacity),
      2,
    ),
    strokeColor: normalizeHexColor(rawStroke, DEFAULT_LAYER_STYLE.strokeColor),
    ...(rawStrokeColor !== undefined ? { rawStrokeColor } : {}),
    strokeWidth: round(
      clamp(Number(styleValue(style, "strokeWidth")), 0, 32, DEFAULT_LAYER_STYLE.strokeWidth),
      1,
    ),
    strokeOpacity: round(
      clamp(Number(styleValue(style, "strokeOpacity")), 0, 1, DEFAULT_LAYER_STYLE.strokeOpacity),
      2,
    ),
    circleRadius: round(
      clamp(Number(styleValue(style, "circleRadius")), 0, 64, DEFAULT_LAYER_STYLE.circleRadius),
      1,
    ),
  };
}

/** Compute only the bounded style fields that changed relative to the saved baseline. */
export function diffLayerStyleDraft(
  draft: LayerStyleDraft,
  baseline: LayerStyleDraft,
  mode: Exclude<LayerStyleEditMode, null>,
): Record<string, string | number> {
  const patch: Record<string, string | number> = {};
  if (Math.abs(draft.opacity - baseline.opacity) > 0.005) {
    patch.opacity = round(clamp(draft.opacity, 0, 1, baseline.opacity), 2);
  }
  if (mode === "opacity") return patch;

  const draftFill = draft.rawFillColor ?? draft.fillColor;
  const baselineFill = baseline.rawFillColor ?? baseline.fillColor;
  if (draft.fillColor && draftFill !== baselineFill) {
    patch.fillColor = normalizeHexColor(draft.fillColor, DEFAULT_LAYER_STYLE.fillColor);
  }
  if (
    draft.fillOpacity !== undefined &&
    baseline.fillOpacity !== undefined &&
    Math.abs(draft.fillOpacity - baseline.fillOpacity) > 0.005
  ) {
    patch.fillOpacity = round(clamp(draft.fillOpacity, 0, 1, baseline.fillOpacity), 2);
  }
  const draftStroke = draft.rawStrokeColor ?? draft.strokeColor;
  const baselineStroke = baseline.rawStrokeColor ?? baseline.strokeColor;
  if (draft.strokeColor && draftStroke !== baselineStroke) {
    patch.strokeColor = normalizeHexColor(draft.strokeColor, DEFAULT_LAYER_STYLE.strokeColor);
  }
  if (
    draft.strokeWidth !== undefined &&
    baseline.strokeWidth !== undefined &&
    Math.abs(draft.strokeWidth - baseline.strokeWidth) > 0.05
  ) {
    patch.strokeWidth = round(clamp(draft.strokeWidth, 0, 32, baseline.strokeWidth), 1);
  }
  if (
    draft.strokeOpacity !== undefined &&
    baseline.strokeOpacity !== undefined &&
    Math.abs(draft.strokeOpacity - baseline.strokeOpacity) > 0.005
  ) {
    patch.strokeOpacity = round(clamp(draft.strokeOpacity, 0, 1, baseline.strokeOpacity), 2);
  }
  if (
    draft.circleRadius !== undefined &&
    baseline.circleRadius !== undefined &&
    Math.abs(draft.circleRadius - baseline.circleRadius) > 0.05
  ) {
    patch.circleRadius = round(clamp(draft.circleRadius, 0, 64, baseline.circleRadius), 1);
  }
  return patch;
}

/** Whether a draft has unsaved changes compared to its saved baseline. */
export function isLayerStyleDirty(
  draft: LayerStyleDraft,
  baseline: LayerStyleDraft,
  mode: Exclude<LayerStyleEditMode, null>,
): boolean {
  return Object.keys(diffLayerStyleDraft(draft, baseline, mode)).length > 0;
}

/**
 * Produce a cloned layer carrying a live preview style draft.
 *
 * When `baseline` is provided, only fields that actually changed relative to
 * `baseline` overwrite `layer`, preserving exact unrounded saved values on
 * untouched fields.
 */
export function applyLayerStyleDraftToLayer(
  layer: GeoLibreLayer,
  draft: LayerStyleDraft,
  mode: Exclude<LayerStyleEditMode, null>,
  groupOpacityMultiplier = 1,
  baseline?: LayerStyleDraft,
): GeoLibreLayer {
  const patch = baseline ? diffLayerStyleDraft(draft, baseline, mode) : null;
  const rawOpacity =
    patch === null
      ? draft.opacity
      : typeof patch.opacity === "number"
        ? patch.opacity
        : layer.opacity;
  const effectiveOpacity = round(
    clamp(rawOpacity * groupOpacityMultiplier, 0, 1, layer.opacity),
    4,
  );
  if (mode === "opacity") {
    return { ...layer, opacity: effectiveOpacity };
  }
  const styleUpdates: Partial<GeoLibreLayer["style"]> =
    patch === null
      ? {
          ...(draft.fillColor !== undefined ? { fillColor: draft.fillColor } : {}),
          ...(draft.fillOpacity !== undefined ? { fillOpacity: draft.fillOpacity } : {}),
          ...(draft.strokeColor !== undefined ? { strokeColor: draft.strokeColor } : {}),
          ...(draft.strokeWidth !== undefined ? { strokeWidth: draft.strokeWidth } : {}),
          ...(draft.strokeOpacity !== undefined ? { strokeOpacity: draft.strokeOpacity } : {}),
          ...(draft.circleRadius !== undefined ? { circleRadius: draft.circleRadius } : {}),
        }
      : (() => {
          const { opacity: _opacity, ...rest } = patch;
          return rest as Partial<GeoLibreLayer["style"]>;
        })();
  return {
    ...layer,
    opacity: effectiveOpacity,
    style: {
      ...layer.style,
      ...styleUpdates,
    },
  };
}

export interface LayerStyleEditorRenderOptions {
  layerId: string;
  layerName: string;
  mode: Exclude<LayerStyleEditMode, null>;
  draft: LayerStyleDraft;
  dirty: boolean;
  saving: boolean;
  canSave: boolean;
  onChange(next: LayerStyleDraft): void;
  onApply(): void;
  onReset(): void;
}

function createRangeRow(options: {
  layerId: string;
  field: string;
  label: string;
  min: number;
  max: number;
  step: number;
  value: number;
  disabled: boolean;
  formatValue(v: number): string;
  onInput(next: number): void;
}): HTMLElement {
  const row = document.createElement("label");
  row.className = "style-editor-field";

  const head = document.createElement("span");
  head.className = "style-editor-field-head";
  const labelEl = document.createElement("span");
  labelEl.textContent = options.label;
  const readout = document.createElement("span");
  readout.className = "style-editor-value";
  readout.textContent = options.formatValue(options.value);
  head.append(labelEl, readout);

  const input = document.createElement("input");
  input.type = "range";
  input.className = "style-editor-range";
  input.min = String(options.min);
  input.max = String(options.max);
  input.step = String(options.step);
  input.value = String(options.value);
  input.disabled = options.disabled;
  input.dataset.styleControl = `${options.layerId}:${options.field}`;
  input.setAttribute("aria-label", options.label);
  input.addEventListener("input", () => {
    const parsed = Number.parseFloat(input.value);
    if (!Number.isFinite(parsed)) return;
    readout.textContent = options.formatValue(parsed);
    options.onInput(parsed);
  });

  row.append(head, input);
  return row;
}

function createColorRow(options: {
  layerId: string;
  field: string;
  label: string;
  value: string;
  disabled: boolean;
  onInput(next: string): void;
}): HTMLElement {
  const row = document.createElement("label");
  row.className = "style-editor-color-field";

  const labelEl = document.createElement("span");
  labelEl.className = "style-editor-color-label";
  labelEl.textContent = options.label;

  const input = document.createElement("input");
  input.type = "color";
  input.className = "style-editor-color";
  input.value = options.value;
  input.disabled = options.disabled;
  input.dataset.styleControl = `${options.layerId}:${options.field}`;
  input.setAttribute("aria-label", options.label);
  input.addEventListener("input", () => {
    options.onInput(normalizeHexColor(input.value, options.value));
  });

  row.append(labelEl, input);
  return row;
}

/**
 * Update the edited badge and Apply/Reset buttons in place while dragging sliders
 * or picking colors so native inputs are never unmounted mid-interaction.
 */
export function patchStyleEditorStateInPlace(
  container: HTMLElement,
  layerId: string,
  state: { dirty: boolean; saving: boolean; canSave: boolean },
): void {
  const escape = (val: string): string =>
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(val)
      : val.replace(/["\\]/g, "\\$&");
  const escapedId = escape(layerId);
  const row = container.querySelector<HTMLElement>(`li[data-layer-id="${escapedId}"]`);
  if (row) {
    const metaRow = row.querySelector<HTMLElement>(".layer-meta-row");
    const existingBadge = metaRow?.querySelector<HTMLElement>(".layer-edited-badge");
    if (state.dirty && metaRow && !existingBadge) {
      const badge = document.createElement("span");
      badge.className = "layer-edited-badge";
      badge.textContent = t("unsavedStyleBadge");
      metaRow.append(badge);
    } else if (!state.dirty && existingBadge) {
      existingBadge.remove();
    }
  }
  const resetBtn = container.querySelector<HTMLButtonElement>(
    `button[data-style-action="${escape(`${layerId}:reset`)}"]`,
  );
  if (resetBtn) resetBtn.disabled = !state.dirty || state.saving;
  const applyBtn = container.querySelector<HTMLButtonElement>(
    `button[data-style-action="${escape(`${layerId}:apply`)}"]`,
  );
  if (applyBtn) applyBtn.disabled = !state.canSave || !state.dirty || state.saving;
}

/** Handle one live style slider/color change without rebuilding the Layers drawer DOM. */
export function applyLiveStyleInput(params: {
  layerId: string;
  draft: LayerStyleDraft;
  inspectorEl: HTMLElement;
  updateDraft(
    id: string,
    draft: LayerStyleDraft,
  ): { mode: Exclude<LayerStyleEditMode, null>; baseline: LayerStyleDraft; dirty: boolean } | null;
  previewOnMap(
    id: string,
    draft: LayerStyleDraft,
    mode: Exclude<LayerStyleEditMode, null>,
    baseline: LayerStyleDraft,
  ): void;
  getSaveFlags(): { savePending: boolean; canSave: boolean } | undefined;
}): void {
  const updated = params.updateDraft(params.layerId, params.draft);
  if (!updated) return;
  params.previewOnMap(params.layerId, params.draft, updated.mode, updated.baseline);
  const flags = params.getSaveFlags();
  patchStyleEditorStateInPlace(params.inspectorEl, params.layerId, {
    dirty: updated.dirty,
    saving: Boolean(flags?.savePending),
    canSave: Boolean(flags?.canSave),
  });
}

/** Render the compact expandable per-layer style editor DOM block. */
export function renderLayerStyleEditor(opts: LayerStyleEditorRenderOptions): HTMLElement {
  const panel = document.createElement("div");
  panel.className = "layer-style-editor";
  panel.dataset.styleEditor = opts.layerId;
  panel.setAttribute("role", "group");
  panel.setAttribute("aria-label", t("editStyle", { name: opts.layerName }));

  const formatPct = (v: number): string => `${Math.round(v * 100)}%`;
  const formatPx = (v: number): string => `${round(v, 1)} px`;
  let liveDraft: LayerStyleDraft = { ...opts.draft };
  const emitChange = (patch: Partial<LayerStyleDraft>): void => {
    liveDraft = { ...liveDraft, ...patch };
    opts.onChange(liveDraft);
  };

  panel.append(
    createRangeRow({
      layerId: opts.layerId,
      field: "opacity",
      label: t("opacity"),
      min: 0,
      max: 1,
      step: 0.05,
      value: liveDraft.opacity,
      disabled: opts.saving,
      formatValue: formatPct,
      onInput: (opacity) => emitChange({ opacity }),
    }),
  );

  if (opts.mode === "vector") {
    const colorGrid = document.createElement("div");
    colorGrid.className = "style-editor-colors";
    colorGrid.append(
      createColorRow({
        layerId: opts.layerId,
        field: "fillColor",
        label: t("fillColor"),
        value: liveDraft.fillColor ?? DEFAULT_LAYER_STYLE.fillColor,
        disabled: opts.saving,
        onInput: (fillColor) => emitChange({ fillColor, rawFillColor: undefined }),
      }),
      createColorRow({
        layerId: opts.layerId,
        field: "strokeColor",
        label: t("strokeColor"),
        value: liveDraft.strokeColor ?? DEFAULT_LAYER_STYLE.strokeColor,
        disabled: opts.saving,
        onInput: (strokeColor) => emitChange({ strokeColor, rawStrokeColor: undefined }),
      }),
    );
    panel.append(
      colorGrid,
      createRangeRow({
        layerId: opts.layerId,
        field: "fillOpacity",
        label: t("fillOpacity"),
        min: 0,
        max: 1,
        step: 0.05,
        value: liveDraft.fillOpacity ?? DEFAULT_LAYER_STYLE.fillOpacity,
        disabled: opts.saving,
        formatValue: formatPct,
        onInput: (fillOpacity) => emitChange({ fillOpacity }),
      }),
      createRangeRow({
        layerId: opts.layerId,
        field: "strokeWidth",
        label: t("strokeWidth"),
        min: 0,
        max: 16,
        step: 0.5,
        value: liveDraft.strokeWidth ?? DEFAULT_LAYER_STYLE.strokeWidth,
        disabled: opts.saving,
        formatValue: formatPx,
        onInput: (strokeWidth) => emitChange({ strokeWidth }),
      }),
      createRangeRow({
        layerId: opts.layerId,
        field: "circleRadius",
        label: t("circleRadius"),
        min: 0,
        max: 24,
        step: 1,
        value: liveDraft.circleRadius ?? DEFAULT_LAYER_STYLE.circleRadius,
        disabled: opts.saving,
        formatValue: formatPx,
        onInput: (circleRadius) => emitChange({ circleRadius }),
      }),
    );
  }

  const actions = document.createElement("div");
  actions.className = "style-editor-actions";

  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "style-editor-btn";
  resetBtn.dataset.styleAction = `${opts.layerId}:reset`;
  resetBtn.disabled = !opts.dirty || opts.saving;
  resetBtn.textContent = t("resetStyle");
  resetBtn.addEventListener("click", () => opts.onReset());

  const applyBtn = document.createElement("button");
  applyBtn.type = "button";
  applyBtn.className = "style-editor-btn style-editor-btn-primary";
  applyBtn.dataset.styleAction = `${opts.layerId}:apply`;
  applyBtn.disabled = !opts.canSave || !opts.dirty || opts.saving;
  applyBtn.textContent = opts.saving ? t("applyingStyle") : t("applyStyle");
  applyBtn.addEventListener("click", () => opts.onApply());

  actions.append(resetBtn, applyBtn);
  panel.append(actions);
  return panel;
}

import {
  applyGroupEffects,
  styleValue,
  type GeoLibreLayer,
  type GeoLibreProject,
} from "@geolibre/core";
import { getLayerBounds } from "@geolibre/map/headless";
import {
  createElement,
  Eye,
  EyeOff,
  LocateFixed,
  RotateCcw,
  Save,
  SlidersHorizontal,
  X,
} from "lucide";
import { sanitizeCssColor } from "./legend-panel";
import { previewI18n } from "./preview-i18n";
import {
  extractLayerStyleDraft,
  getLayerStyleEditMode,
  isLayerStyleDirty,
  renderLayerStyleEditor,
  type LayerStyleDraft,
  type LayerStyleEditMode,
} from "./style-editor";
import { classifyPreviewLayer, type PreviewRenderKind } from "./unsupported-content";

const t = previewI18n.getFixedT(null, "translation", "mcpPreview.layers");

export type BoundsTuple = [number, number, number, number];

export interface LayerInspectorEntry {
  id: string;
  name: string;
  type: GeoLibreLayer["type"];
  typeLabel: string;
  groupName?: string;
  visible: boolean;
  supported: boolean;
  renderKind: PreviewRenderKind | null;
  styleEditMode: LayerStyleEditMode;
  layer: GeoLibreLayer;
  unsupportedReason?: string;
  swatchColor: string | null;
  bounds: BoundsTuple | null;
}

const KNOWN_TYPE_KEYS = new Set<string>([
  "geojson",
  "raster",
  "xyz",
  "wms",
  "wmts",
  "vector-tiles",
  "image",
  "pmtiles",
  "cog",
  "mbtiles",
  "video",
  "lidar",
  "3d-tiles",
  "zarr",
  "arcgis",
  "gaussian-splat",
  "vector-file",
  "duckdb-query",
  "deckgl-viz",
]);

function isValidBounds(value: unknown): value is BoundsTuple {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every((coord) => typeof coord === "number" && Number.isFinite(coord)) &&
    value[1] >= -90 &&
    value[1] <= 90 &&
    value[3] >= -90 &&
    value[3] <= 90 &&
    value[1] <= value[3]
  );
}

/** Compute [west, south, east, north] from 4 image/COG [lng, lat] corners. */
export function boundsFromCorners(
  corners: ReadonlyArray<readonly [number, number]>,
): BoundsTuple | null {
  if (corners.length === 0) return null;
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  for (const pair of corners) {
    if (
      !Array.isArray(pair) ||
      pair.length < 2 ||
      !Number.isFinite(pair[0]) ||
      !Number.isFinite(pair[1])
    ) {
      return null;
    }
    if (pair[0] < west) west = pair[0];
    if (pair[0] > east) east = pair[0];
    if (pair[1] < south) south = pair[1];
    if (pair[1] > north) north = pair[1];
  }
  const candidate: BoundsTuple = [west, south, east, north];
  return isValidBounds(candidate) ? candidate : null;
}

/**
 * Best available geographic bounds for a layer in the preview:
 * runtime-discovered COG/PMTiles bounds, GeoJSON / stored bounds via
 * `@geolibre/map/headless`, or image overlay corner coordinates.
 */
export function getPreviewLayerBounds(
  layer: GeoLibreLayer,
  discoveredBounds?: ReadonlyMap<string, BoundsTuple>,
): BoundsTuple | null {
  const discovered = discoveredBounds?.get(layer.id);
  if (discovered && isValidBounds(discovered)) return discovered;

  const coreBounds = getLayerBounds(layer);
  if (coreBounds && isValidBounds(coreBounds)) return coreBounds;

  if (layer.type === "image") {
    const coords = (layer.source as Record<string, unknown> | undefined)?.coordinates;
    if (Array.isArray(coords) && coords.length >= 4) {
      return boundsFromCorners(coords as Array<[number, number]>);
    }
  }
  return null;
}

function layerSwatchColor(layer: GeoLibreLayer): string | null {
  const stops = layer.style.vectorStyleStops;
  if (
    (layer.style.vectorStyleMode === "graduated" ||
      layer.style.vectorStyleMode === "categorized") &&
    Array.isArray(stops) &&
    stops.length > 0 &&
    typeof stops[0]?.color === "string"
  ) {
    return sanitizeCssColor(stops[0].color, "") || null;
  }
  if (layer.type === "geojson" || layer.type === "vector-tiles" || layer.type === "pmtiles") {
    const color = styleValue(layer.style, "fillColor") || styleValue(layer.style, "strokeColor");
    if (typeof color === "string") return sanitizeCssColor(color, "") || null;
  }
  return null;
}

/** Build the ordered top-to-bottom list of layer rows for the Layers inspector. */
export function buildLayerInspectorEntries(
  project: GeoLibreProject,
  visibilityById: ReadonlyMap<string, boolean>,
  discoveredBounds?: ReadonlyMap<string, BoundsTuple>,
): LayerInspectorEntry[] {
  const effectiveLayers = applyGroupEffects(project.layers, project.layerGroups ?? []);
  const groupNameById = new Map(
    (project.layerGroups ?? []).map((group) => [group.id, group.name] as const),
  );
  const rawById = new Map(project.layers.map((layer) => [layer.id, layer] as const));
  // Saved order is bottom-to-top; inspector displays top-to-bottom like Desktop.
  return [...effectiveLayers].reverse().map((layer) => {
    const classification = classifyPreviewLayer(layer);
    const rawLayer = rawById.get(layer.id) ?? layer;
    const typeKey = KNOWN_TYPE_KEYS.has(layer.type) ? layer.type : "other";
    const visible = visibilityById.has(layer.id)
      ? visibilityById.get(layer.id) === true
      : layer.visible;
    return {
      id: layer.id,
      name: layer.name,
      type: layer.type,
      typeLabel: t(`types.${typeKey}`),
      groupName: layer.groupId ? groupNameById.get(layer.groupId) : undefined,
      visible,
      supported: classification.kind !== null,
      renderKind: classification.kind,
      styleEditMode: getLayerStyleEditMode(rawLayer, classification.kind),
      layer: rawLayer,
      unsupportedReason: classification.unsupportedReason,
      swatchColor: layerSwatchColor(rawLayer),
      bounds: getPreviewLayerBounds(layer, discoveredBounds),
    };
  });
}

export interface LayerInspectorHandlers {
  onToggleVisibility(layerId: string, visible: boolean): void;
  onZoomToLayer(layerId: string): void;
  onResetView(): void;
  onClose(): void;
  onSaveVisibility?(): void;
  onToggleStyleEditor?(layerId: string): void;
  onPreviewStyle?(layerId: string, draft: LayerStyleDraft): void;
  onApplyStyle?(layerId: string): void;
  onResetStyle?(layerId: string): void;
}

export interface LayerInspectorOptions {
  canSave?: boolean;
  visibilityDirty?: boolean;
  savePending?: boolean;
  expandedStyleLayerId?: string | null;
  styleDrafts?: ReadonlyMap<string, LayerStyleDraft>;
  styleBaselines?: ReadonlyMap<string, LayerStyleDraft>;
  styleSavePendingLayerId?: string | null;
}

/** Render the collapsible Layers panel into `container`. */
export function renderLayerInspector(
  container: HTMLElement,
  entries: readonly LayerInspectorEntry[],
  handlers: LayerInspectorHandlers,
  options: LayerInspectorOptions = {},
): void {
  container.replaceChildren();
  container.setAttribute("aria-label", t("title"));

  const header = document.createElement("div");
  header.className = "preview-panel-header";

  const titleGroup = document.createElement("div");
  titleGroup.className = "preview-panel-title-group";
  const heading = document.createElement("h2");
  heading.className = "preview-panel-title";
  heading.textContent = t("title");
  const subtitle = document.createElement("span");
  subtitle.className = "preview-panel-subtitle";
  subtitle.textContent = options.canSave ? t("explicitSaveHint") : t("readOnlyHint");
  titleGroup.append(heading, subtitle);

  const headerActions = document.createElement("div");
  headerActions.className = "preview-panel-header-actions";

  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "preview-icon-btn";
  resetBtn.dataset.inspectorAction = "reset-view";
  resetBtn.setAttribute("aria-label", previewI18n.t("mcpPreview.toolbar.resetView"));
  resetBtn.title = previewI18n.t("mcpPreview.toolbar.resetView");
  resetBtn.append(createElement(RotateCcw, { width: 14, height: 14, "aria-hidden": "true" }));
  resetBtn.addEventListener("click", () => handlers.onResetView());

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "preview-icon-btn";
  closeBtn.dataset.inspectorAction = "close";
  closeBtn.setAttribute("aria-label", t("close"));
  closeBtn.title = t("close");
  closeBtn.append(createElement(X, { width: 14, height: 14, "aria-hidden": "true" }));
  closeBtn.addEventListener("click", () => handlers.onClose());

  headerActions.append(resetBtn, closeBtn);
  header.append(titleGroup, headerActions);
  container.append(header);

  const body = document.createElement("div");
  body.className = "preview-panel-body";

  if (entries.length === 0) {
    const empty = document.createElement("p");
    empty.className = "preview-panel-empty";
    empty.textContent = t("empty");
    body.append(empty);
    container.append(body);
    return;
  }

  const list = document.createElement("ul");
  list.className = "layer-list";

  for (const entry of entries) {
    const item = document.createElement("li");
    item.className = "layer-row";
    item.dataset.layerId = entry.id;
    if (!entry.supported) item.classList.add("layer-row-unsupported");
    else if (!entry.visible) item.classList.add("layer-row-hidden");

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "layer-visibility-btn";
    toggle.dataset.layerToggle = entry.id;
    toggle.setAttribute("role", "switch");
    toggle.setAttribute("aria-checked", String(entry.supported && entry.visible));
    toggle.setAttribute("aria-label", t("toggleVisibility", { name: entry.name }));
    toggle.disabled = !entry.supported;
    toggle.append(
      createElement(entry.supported && entry.visible ? Eye : EyeOff, {
        width: 14,
        height: 14,
        "aria-hidden": "true",
      }),
    );
    if (entry.supported) {
      toggle.addEventListener("click", () => handlers.onToggleVisibility(entry.id, !entry.visible));
    }

    const info = document.createElement("div");
    info.className = "layer-info";

    const nameRow = document.createElement("div");
    nameRow.className = "layer-name-row";

    if (entry.swatchColor) {
      const swatch = document.createElement("span");
      swatch.className = "layer-swatch";
      swatch.setAttribute("aria-hidden", "true");
      swatch.style.backgroundColor = entry.swatchColor;
      nameRow.append(swatch);
    }

    const name = document.createElement("span");
    name.className = "layer-name";
    name.textContent = entry.name;
    name.title = entry.name;
    nameRow.append(name);
    info.append(nameRow);

    const metaRow = document.createElement("div");
    metaRow.className = "layer-meta-row";

    const typeBadge = document.createElement("span");
    typeBadge.className = "layer-type-badge";
    typeBadge.textContent = entry.typeLabel;
    metaRow.append(typeBadge);

    if (entry.groupName) {
      const groupBadge = document.createElement("span");
      groupBadge.className = "layer-group-badge";
      groupBadge.textContent = entry.groupName;
      metaRow.append(groupBadge);
    }

    if (!entry.supported) {
      const unsupported = document.createElement("span");
      unsupported.className = "layer-unsupported-badge";
      unsupported.textContent = t("unsupported");
      if (entry.unsupportedReason) {
        unsupported.title = t("unsupportedReason", { reason: entry.unsupportedReason });
      }
      metaRow.append(unsupported);
    }

    info.append(metaRow);

    if (!entry.supported && entry.unsupportedReason) {
      const reason = document.createElement("p");
      reason.className = "layer-unsupported-reason";
      reason.textContent = entry.unsupportedReason;
      info.append(reason);
    }

    const rowMain = document.createElement("div");
    rowMain.className = "layer-row-main";

    const editMode = entry.styleEditMode;
    const baseline =
      editMode !== null
        ? (options.styleBaselines?.get(entry.id) ?? extractLayerStyleDraft(entry.layer, editMode))
        : undefined;
    const draft = editMode !== null ? (options.styleDrafts?.get(entry.id) ?? baseline) : undefined;
    const styleDirty =
      editMode !== null && draft !== undefined && baseline !== undefined
        ? isLayerStyleDirty(draft, baseline, editMode)
        : false;
    const styleExpanded = editMode !== null && options.expandedStyleLayerId === entry.id;

    if (styleDirty) {
      const dirtyBadge = document.createElement("span");
      dirtyBadge.className = "layer-edited-badge";
      dirtyBadge.textContent = t("unsavedStyleBadge");
      metaRow.append(dirtyBadge);
    }

    const rowActions = document.createElement("div");
    rowActions.className = "layer-row-actions";

    if (editMode !== null && handlers.onToggleStyleEditor) {
      const styleBtn = document.createElement("button");
      styleBtn.type = "button";
      styleBtn.className = "preview-icon-btn layer-style-btn";
      styleBtn.classList.toggle("layer-style-btn-active", styleExpanded);
      styleBtn.dataset.layerStyleToggle = entry.id;
      styleBtn.setAttribute("aria-expanded", String(styleExpanded));
      styleBtn.setAttribute("aria-label", t("editStyle", { name: entry.name }));
      styleBtn.title = t("editStyle", { name: entry.name });
      styleBtn.append(
        createElement(SlidersHorizontal, { width: 14, height: 14, "aria-hidden": "true" }),
      );
      styleBtn.addEventListener("click", () => handlers.onToggleStyleEditor?.(entry.id));
      rowActions.append(styleBtn);
    }

    const zoomBtn = document.createElement("button");
    zoomBtn.type = "button";
    zoomBtn.className = "preview-icon-btn layer-zoom-btn";
    zoomBtn.dataset.layerZoom = entry.id;
    const canZoom = entry.bounds !== null;
    zoomBtn.disabled = !canZoom;
    zoomBtn.setAttribute(
      "aria-label",
      canZoom ? t("zoomToLayer", { name: entry.name }) : t("noBounds", { name: entry.name }),
    );
    zoomBtn.title = canZoom
      ? t("zoomToLayer", { name: entry.name })
      : t("noBounds", { name: entry.name });
    zoomBtn.append(createElement(LocateFixed, { width: 14, height: 14, "aria-hidden": "true" }));
    if (canZoom) {
      zoomBtn.addEventListener("click", () => handlers.onZoomToLayer(entry.id));
    }
    rowActions.append(zoomBtn);

    rowMain.append(toggle, info, rowActions);
    item.append(rowMain);

    if (styleExpanded && editMode !== null && draft !== undefined) {
      item.append(
        renderLayerStyleEditor({
          layerId: entry.id,
          layerName: entry.name,
          mode: editMode,
          draft,
          dirty: styleDirty,
          saving: options.styleSavePendingLayerId === entry.id || Boolean(options.savePending),
          canSave: Boolean(options.canSave),
          onChange: (next) => handlers.onPreviewStyle?.(entry.id, next),
          onApply: () => handlers.onApplyStyle?.(entry.id),
          onReset: () => handlers.onResetStyle?.(entry.id),
        }),
      );
    }

    list.append(item);
  }

  body.append(list);
  container.append(body);

  if (options.canSave && options.visibilityDirty && handlers.onSaveVisibility) {
    const footer = document.createElement("div");
    footer.className = "preview-panel-footer";
    const saveVisBtn = document.createElement("button");
    saveVisBtn.type = "button";
    saveVisBtn.className = "style-editor-btn style-editor-btn-primary layer-save-vis-btn";
    saveVisBtn.dataset.inspectorAction = "save-visibility";
    saveVisBtn.disabled = Boolean(options.savePending);
    saveVisBtn.append(
      createElement(Save, { width: 13, height: 13, "aria-hidden": "true" }),
      document.createTextNode(
        options.savePending ? previewI18n.t("mcpPreview.toolbar.saving") : t("saveVisibility"),
      ),
    );
    saveVisBtn.addEventListener("click", () => handlers.onSaveVisibility?.());
    footer.append(saveVisBtn);
    container.append(footer);
  }
}

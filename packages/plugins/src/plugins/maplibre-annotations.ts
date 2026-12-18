import { builtInPluginProperties } from "../builtin-plugin-metadata";
import { updateGeoJsonSourceData } from "@geolibre/map/geojson-source-data";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer, useAppStore } from "@geolibre/core";
import type { Feature, FeatureCollection, Position } from "geojson";
// A value (not type-only) namespace import: main added runtime use of
// `maplibregl.LngLat`/`maplibregl.Marker` here, and v6 has no default export.
import * as maplibregl from "maplibre-gl";
import type { GeoLibreAppAPI, GeoLibreMapControlPosition, GeoLibrePlugin } from "../types";
import { ANNOTATIONS_PLUGIN_ID } from "../plugin-ids";
import {
  ANNOTATION_IMAGE_ACCEPT,
  PIN_ICON_MAX_SIDE,
  PLACED_IMAGE_MAX_SIDE,
  clampAnnotationIconSize,
  isSvgDataUrl,
  normalizeAnnotationImageUrl,
  rasterizeSvgDataUrl,
  readAnnotationImageFile,
  titleFromImageFileName,
} from "./annotation-image";
import { type AnnotationMarker, createAnnotationMarker } from "./annotation-marker";
import { getControlMap } from "./style-map";

/**
 * Annotation layer plugin: lightweight cartographic decoration (free text,
 * arrows, and highlight shapes) drawn directly on the map and stored in the
 * project. Unlike the GeoEditor plugin (which edits real geographic features
 * through Geoman), annotations are decoration: they reuse none of Geoman's
 * editing engine. Instead this plugin draws with plain MapLibre interactions
 * and writes the result into a single tagged GeoJSON layer, so it renders
 * through the standard layer-sync path (and is therefore captured by the Print
 * layout and persisted in `.geolibre.json`) with no special rendering code.
 *
 * Annotation features carry simplestyle-spec properties (`stroke`, `fill`,
 * `stroke-width`, `fill-opacity`) so each shape keeps its own color/width via
 * the layer-sync simplestyle path, and text uses the `text_marker` shape
 * convention the geojson symbol layer already understands.
 */

export const ANNOTATIONS_SOURCE_KIND = "annotation";
const ANNOTATIONS_LAYER_NAME = "Annotations";
const ANNOTATIONS_SOURCE_PATH = "annotations://layer";

// Shared with the layer-sync text-marker rendering: a point with this shape and
// a `text` property is drawn as a label rather than a circle.
const TEXT_MARKER_SHAPE = "text_marker";

const PREVIEW_SOURCE_ID = "geolibre-annotation-preview";
const PREVIEW_FILL_LAYER_ID = "geolibre-annotation-preview-fill";
const PREVIEW_LINE_LAYER_ID = "geolibre-annotation-preview-line";
const ANNOTATION_TOOLS_ID = "geolibre-annotation-tools";

const DEFAULT_COLOR = "#ef4444";
const DEFAULT_WIDTH = 3;
const FILL_OPACITY = 0.25;
const ELLIPSE_SEGMENTS = 72;
const DEFAULT_PIN_ICON_SIZE = 36;
const MIN_PIN_ICON_SIZE = 16;
const MAX_PIN_ICON_SIZE = 128;
const DEFAULT_PLACED_IMAGE_SIZE = 48;
const MIN_PLACED_IMAGE_SIZE = 16;
const MAX_PLACED_IMAGE_SIZE = 256;
const MARKER_DRAG_THRESHOLD_PX = 4;
// Arrowhead size in screen pixels, converted to geographic coordinates at draw
// time so the head matches the shaft at the zoom it was drawn.
const ARROWHEAD_LENGTH_PX = 16;
const ARROWHEAD_HALF_WIDTH_PX = 8;
/** Sentinel threshold below which a projected point is treated as off-screen (e.g. Cesium horizon occlusion). */
const OFF_SCREEN_THRESHOLD_PX = -1e5;

function isValidProjectedPoint(point: { x: number; y: number }): boolean {
  return (
    Number.isFinite(point.x) &&
    Number.isFinite(point.y) &&
    point.x > OFF_SCREEN_THRESHOLD_PX &&
    point.y > OFF_SCREEN_THRESHOLD_PX
  );
}

type AnnotationTool =
  | "text"
  | "pin"
  | "sticky_note"
  | "placed_image"
  | "arrow"
  | "rectangle"
  | "ellipse"
  | "freehand";

// State is module-scope, so this plugin is a single-instance singleton (one
// shared toolbar/editor across the app), matching the GeoEditor plugin. That is
// fine for the single-map desktop/web/embed builds; it would need per-instance
// state to support several independent maps on one page (e.g. a multi-cell
// notebook), which is not a target for this first version.
let annotationsPosition: GeoLibreMapControlPosition = "top-left";
let toolbarControl: AnnotationToolbarControl | null = null;
let appApi: GeoLibreAppAPI | null = null;
let pluginActive = false;
let activeTool: AnnotationTool | null = null;
let strokeColor = DEFAULT_COLOR;
let strokeWidth = DEFAULT_WIDTH;
let annotationLayerId: string | null = null;
let movingAnnotationId: string | null = null;
let unregisterRightPanelDisposer: (() => void) | null = null;

// Transient draw state.
let boundMap: maplibregl.Map | null = null;
let arrowStart: maplibregl.LngLat | null = null;
let dragStart: maplibregl.LngLat | null = null;
let freehandPath: Position[] = [];
let isDragging = false;
let activeTextInput: HTMLInputElement | null = null;
// Idempotent finisher for the open text input (commits or discards once).
let finishTextInput: ((save: boolean) => void) | null = null;

export { ANNOTATIONS_PLUGIN_ID };

export const maplibreAnnotationsPlugin: GeoLibrePlugin = {
  ...builtInPluginProperties("maplibre-gl-annotations"),

  // Elements live in a store GeoJSON layer every engine draws; the draw
  // preview and the pin/sticky/image markers go through the control map facade
  // (`getControlMap`) and `project` (see annotation-marker.ts).

  activate: (app: GeoLibreAppAPI) => {
    appApi = app;
    pluginActive = true;

    toolbarControl ??= new AnnotationToolbarControl();
    const added = app.addMapControl(toolbarControl, annotationsPosition);
    if (!added) {
      toolbarControl = null;
      appApi = null;
      pluginActive = false;
      return false;
    }

    const map = getControlMap(app);
    if (map) bindMap(map);
    rediscoverAnnotationLayer();

    if (typeof app.registerRightPanel === "function") {
      unregisterRightPanelDisposer = app.registerRightPanel({
        id: "geolibre-elements-panel",
        title: () => labels.elementsPanelTitle || "Elements",
        dock: "replace-style",
        render: (container) => renderElementsPanel(container),
      });
    }
  },
  deactivate: (app: GeoLibreAppAPI) => {
    setActiveTool(null);
    cancelTextInput();
    unbindMap();
    if (toolbarControl) {
      app.removeMapControl(toolbarControl);
      toolbarControl = null;
    }
    unregisterRightPanelDisposer?.();
    unregisterRightPanelDisposer = null;
    // Drop the tracked layer id so a later activation (e.g. after opening a new
    // project) re-discovers from scratch rather than trusting a stale id.
    annotationLayerId = null;
    pluginActive = false;
    appApi = null;
  },
  getMapControlPosition: () => annotationsPosition,
  setMapControlPosition: (app: GeoLibreAppAPI, position: GeoLibreMapControlPosition) => {
    if (!toolbarControl) {
      annotationsPosition = position;
      return;
    }
    const previousPosition = annotationsPosition;
    annotationsPosition = position;
    app.removeMapControl(toolbarControl);
    if (app.addMapControl(toolbarControl, position)) return;
    // Re-adding at the new corner failed; restore the previous position so the
    // toolbar does not vanish and the stored position stays consistent.
    annotationsPosition = previousPosition;
    if (!app.addMapControl(toolbarControl, previousPosition)) {
      // Both re-adds failed: the control is gone from the map, so run the same
      // teardown as deactivate() (drop draw handlers, cursor, drag-pan, text
      // input, tracked layer) instead of leaving the plugin half-active.
      setActiveTool(null);
      cancelTextInput();
      unbindMap();
      annotationLayerId = null;
      toolbarControl = null;
      pluginActive = false;
      appApi = null;
    }
    return false;
  },
};

// ---------------------------------------------------------------------------
// Toolbar control
// ---------------------------------------------------------------------------

const TOOL_ICONS: Record<AnnotationTool, string> = {
  text: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7V5h16v2"/><path d="M9 19h6"/><path d="M12 5v14"/></svg>',
  pin: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>',
  sticky_note:
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15.5 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3z"/><path d="M15 3v6h6"/></svg>',
  placed_image:
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
  arrow:
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="19" x2="19" y2="5"/><polyline points="11 5 19 5 19 13"/></svg>',
  rectangle:
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="6" width="16" height="12" rx="1"/></svg>',
  ellipse:
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="12" rx="9" ry="6"/></svg>',
  freehand:
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17c3-6 6-9 9-9s2 5 4 5 2-3 5-3"/></svg>',
};

const TOOL_ORDER: AnnotationTool[] = [
  "text",
  "pin",
  "sticky_note",
  "placed_image",
  "arrow",
  "rectangle",
  "ellipse",
  "freehand",
];

const WIDTH_VALUES = [2, 3, 5] as const;

/**
 * User-facing strings the toolbar cannot translate itself. Defaults are
 * English; the desktop shell pushes translated values via
 * {@link setAnnotationLabels}, mirroring the other framework-agnostic plugins
 * (e.g. `setBasemapControlLabels`) since this package has no direct
 * access to react-i18next.
 */
export interface AnnotationLabels {
  toolbar: string;
  collapse: string;
  expand: string;
  /** Name of the layer the annotations are stored in (shown in the Layers panel). */
  layerName: string;
  elementsPanelTitle: string;
  tools: Partial<Record<AnnotationTool, string>>;
  color: string;
  width: string;
  widthOptions: { thin: string; medium: string; thick: string };
  deleteLast: string;
  clearAll: string;
  newLayer: string;
  edit: string;
  move: string;
  moveToLayer: string;
  textPlaceholder: string;
  pinTitlePrompt: string;
  /** Title label for the sticky-note and placed-image editors. */
  titlePrompt: string;
  pinDescPrompt: string;
  pinDescPlaceholder: string;
  stickyNotePrompt: string;
  stickyNotePlaceholder: string;
  imageUrlPrompt: string;
  customIconPrompt?: string;
  uploadImage?: string;
  uploadedImage?: string;
  replaceImage?: string;
  removeImage?: string;
  imageUploadError?: string;
  overlayMissing?: string;
  attachedLabelPrompt?: string;
  attachedLabelPlaceholder?: string;
  iconSize?: string;
  extentScale?: string;
  dragToResize?: string;
  cancel: string;
  saveElement: string;
  atPoint: string;
  pinnedToExtent: string;
  /** Label of the color picker in the element editor. */
  editorColor: string;
  /** Empty state of the Elements panel. */
  noElements: string;
  moveUp: string;
  moveDown: string;
  deleteElement: string;
}

let labels: AnnotationLabels = {
  toolbar: "Annotation tools",
  collapse: "Collapse annotation tools",
  expand: "Expand annotation tools",
  layerName: ANNOTATIONS_LAYER_NAME,
  elementsPanelTitle: "Elements",
  tools: {
    text: "Text",
    pin: "Pin marker",
    sticky_note: "Sticky note",
    placed_image: "Placed image",
    arrow: "Arrow",
    rectangle: "Rectangle highlight",
    ellipse: "Ellipse highlight",
    freehand: "Freehand highlight",
  },
  color: "Annotation color",
  width: "Line width",
  widthOptions: { thin: "Thin", medium: "Medium", thick: "Thick" },
  deleteLast: "Delete last annotation",
  clearAll: "Clear all annotations",
  newLayer: "New annotation layer",
  edit: "Edit element",
  move: "Move element (then click its new position)",
  moveToLayer: "Move to layer",
  textPlaceholder: "Type label, Enter to place",
  pinTitlePrompt: "Pin title:",
  titlePrompt: "Title",
  pinDescPrompt: "Pin description (optional):",
  pinDescPlaceholder: "Optional description…",
  stickyNotePrompt: "Sticky note text:",
  stickyNotePlaceholder: "Type note details…",
  imageUrlPrompt: "Image URL or Data URI:",
  customIconPrompt: "Custom icon (optional)",
  uploadImage: "Upload image",
  uploadedImage: "Uploaded image",
  replaceImage: "Replace image",
  removeImage: "Remove image",
  imageUploadError: "Unsupported or invalid image file.",
  overlayMissing: "Linked image overlay layer was removed.",
  attachedLabelPrompt: "Label",
  attachedLabelPlaceholder: "Optional label on map…",
  iconSize: "Size",
  extentScale: "Scale",
  dragToResize: "Drag to resize",
  cancel: "Cancel",
  saveElement: "Save Element",
  atPoint: "At Point",
  pinnedToExtent: "Pinned to Extent",
  editorColor: "Color",
  noElements: "No map elements yet.",
  moveUp: "Move Up",
  moveDown: "Move Down",
  deleteElement: "Delete",
};

/**
 * Override the toolbar strings (called from the app layer with translated
 * text). Merges one level deep so a caller may pass a partial `tools` or
 * `widthOptions` without dropping the other nested entries, and relabels an
 * already-mounted toolbar so a runtime language change is reflected immediately.
 */
export function setAnnotationLabels(next: Partial<AnnotationLabels>): void {
  labels = {
    ...labels,
    ...next,
    tools: { ...labels.tools, ...next.tools },
    widthOptions: { ...labels.widthOptions, ...next.widthOptions },
  };
  toolbarControl?.relabel();
}

function widthOptionLabel(value: number): string {
  if (value <= 2) return labels.widthOptions.thin;
  if (value >= 5) return labels.widthOptions.thick;
  return labels.widthOptions.medium;
}

/** A plain-DOM MapLibre control hosting the annotation tools and style inputs. */
class AnnotationToolbarControl implements maplibregl.IControl {
  private container: HTMLElement | null = null;
  private toolsContainer: HTMLElement | null = null;
  private collapseButton: HTMLButtonElement | null = null;
  private toolButtons = new Map<AnnotationTool, HTMLButtonElement>();
  private collapsed = false;
  // Closures that re-apply each element's translated text from `labels`, run on
  // mount and again whenever the active language changes (see relabel()).
  private relabelers: (() => void)[] = [];

  onAdd(): HTMLElement {
    const container = document.createElement("div");
    container.className = "maplibregl-ctrl maplibregl-ctrl-group geolibre-annotations-control";
    this.relabelers = [() => container.setAttribute("aria-label", labels.toolbar)];

    const collapseButton = document.createElement("button");
    collapseButton.type = "button";
    collapseButton.className = "geolibre-annotations-collapse";
    collapseButton.setAttribute("aria-controls", ANNOTATION_TOOLS_ID);
    collapseButton.addEventListener("click", () => {
      this.collapsed = !this.collapsed;
      if (this.collapsed) setActiveTool(null);
      this.syncCollapsedState();
      this.relabel();
    });
    this.applyLabel(collapseButton, () => (this.collapsed ? labels.expand : labels.collapse));
    container.appendChild(collapseButton);

    const toolsContainer = document.createElement("div");
    toolsContainer.id = ANNOTATION_TOOLS_ID;
    toolsContainer.className = "geolibre-annotations-tools";
    container.appendChild(toolsContainer);

    for (const tool of TOOL_ORDER) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "geolibre-annotations-tool";
      button.innerHTML = TOOL_ICONS[tool];
      button.addEventListener("click", () => {
        setActiveTool(activeTool === tool ? null : tool);
      });
      this.applyLabel(button, () => labels.tools[tool] || tool);
      this.toolButtons.set(tool, button);
      toolsContainer.appendChild(button);
    }

    const color = document.createElement("input");
    color.type = "color";
    color.className = "geolibre-annotations-color";
    color.value = strokeColor;
    color.addEventListener("input", () => {
      strokeColor = color.value;
    });
    this.applyLabel(color, () => labels.color);
    toolsContainer.appendChild(color);

    // A cycling button (thin → medium → thick) rather than a native <select>:
    // the icon uses currentColor so it themes with the other tools, and there is
    // no native dropdown popup to theme (which is unreliable in a dark, narrow
    // toolbar). The line in the icon thickens with the selected width.
    const width = document.createElement("button");
    width.type = "button";
    width.className = "geolibre-annotations-width";
    const renderWidth = () => {
      const display = strokeWidth <= 2 ? 2 : strokeWidth >= 5 ? 6 : 4;
      width.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="${display}" stroke-linecap="round"><line x1="4" y1="12" x2="20" y2="12"/></svg>`;
    };
    width.addEventListener("click", () => {
      const values = WIDTH_VALUES as readonly number[];
      const next = values[(values.indexOf(strokeWidth) + 1) % values.length];
      strokeWidth = next ?? DEFAULT_WIDTH;
      renderWidth();
      this.relabel();
    });
    renderWidth();
    this.applyLabel(width, () => `${labels.width}: ${widthOptionLabel(strokeWidth)}`);
    toolsContainer.appendChild(width);

    const newLayer = this.makeActionButton(
      () => labels.newLayer,
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/><rect x="3" y="3" width="18" height="18" rx="2"/></svg>',
      () => createAnnotationLayer(),
    );
    toolsContainer.appendChild(newLayer);

    const deleteLast = this.makeActionButton(
      () => labels.deleteLast,
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-1"/></svg>',
      () => deleteLastAnnotation(),
    );
    toolsContainer.appendChild(deleteLast);

    const clearAll = this.makeActionButton(
      () => labels.clearAll,
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6 6l1 14h10l1-14"/></svg>',
      () => clearAllAnnotations(),
    );
    toolsContainer.appendChild(clearAll);

    this.container = container;
    this.toolsContainer = toolsContainer;
    this.collapseButton = collapseButton;
    this.syncCollapsedState();
    this.relabel();
    return container;
  }

  onRemove(): void {
    this.container?.remove();
    this.container = null;
    this.toolsContainer = null;
    this.collapseButton = null;
    this.toolButtons.clear();
    this.relabelers = [];
  }

  /** Re-apply all translated strings (called on mount and on language change). */
  relabel(): void {
    for (const relabeler of this.relabelers) relabeler();
  }

  /** Point an element's title/aria-label at a label getter and track it for relabel. */
  private applyLabel(element: HTMLElement, getLabel: () => string): void {
    this.relabelers.push(() => {
      const label = getLabel();
      element.title = label;
      element.setAttribute("aria-label", label);
    });
  }

  private makeActionButton(
    getLabel: () => string,
    icon: string,
    onClick: () => void,
  ): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "geolibre-annotations-action";
    button.innerHTML = icon;
    button.addEventListener("click", onClick);
    this.applyLabel(button, getLabel);
    return button;
  }

  /** Reflect the active tool in the toolbar's button styling. */
  syncActiveTool(): void {
    for (const [tool, button] of this.toolButtons) {
      button.classList.toggle("is-active", activeTool === tool);
    }
  }

  /** Reduce the tall toolbar to its toggle while keeping it discoverable. */
  private syncCollapsedState(): void {
    if (!this.container || !this.toolsContainer || !this.collapseButton) return;
    this.container.classList.toggle("is-collapsed", this.collapsed);
    this.toolsContainer.hidden = this.collapsed;
    this.collapseButton.setAttribute("aria-expanded", String(!this.collapsed));
    this.collapseButton.innerHTML = this.collapsed
      ? '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>'
      : '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>';
  }
}

// ---------------------------------------------------------------------------
// Tool activation and map binding
// ---------------------------------------------------------------------------

function setActiveTool(tool: AnnotationTool | null): void {
  if (movingAnnotationId) {
    movingAnnotationId = null;
    if (boundMap) {
      const canvas = liveCanvas(boundMap);
      if (canvas) canvas.style.cursor = tool ? "crosshair" : "";
    }
  }
  if (activeTool === tool) return;
  resetDrawState();
  // Drop any in-progress preview (e.g. an arrow whose start point was placed)
  // so it does not hang on the map after switching tools.
  if (boundMap) clearPreview(boundMap);
  activeTool = tool;
  toolbarControl?.syncActiveTool();

  const map = boundMap;
  if (!map) return;
  // Drag-based tools (rectangle/ellipse/freehand) own the pointer, so suspend
  // map panning while one is active and restore it otherwise.
  const dragTool = tool === "rectangle" || tool === "ellipse" || tool === "freehand";
  if (dragTool) {
    map.dragPan.disable();
  } else {
    map.dragPan.enable();
  }
  map.getCanvas().style.cursor = tool ? "crosshair" : "";

  if (tool && typeof appApi?.openRightPanel === "function") {
    appApi.openRightPanel("geolibre-elements-panel");
  }
}

let activePopupContainer: HTMLElement | null = null;
let activePopupAnnotationId: string | null = null;
let activePopupLngLat: maplibregl.LngLat | null = null;
let activePopupMap: maplibregl.Map | null = null;
let activePopupViewportSize: { width: number; height: number } | null = null;
let activePopupResizeObserver: ResizeObserver | null = null;
let activePopupLastStyle: { visible: boolean; left: number; top: number } | null = null;

function measurePopupViewportSize(map: maplibregl.Map): { width: number; height: number } {
  const container = map.getCanvasContainer();
  const cw = container.clientWidth;
  const ch = container.clientHeight;
  if (cw > 0 && ch > 0) {
    return { width: cw, height: ch };
  }
  const rect = container.getBoundingClientRect();
  return {
    width: cw || rect.width,
    height: ch || rect.height,
  };
}

function handlePopupViewportResize(): void {
  activePopupViewportSize = null;
  repositionElementPopup();
}

function closeElementPopup(): void {
  if (activePopupResizeObserver) {
    activePopupResizeObserver.disconnect();
    activePopupResizeObserver = null;
  }
  if (activePopupMap) {
    activePopupMap.off("move", repositionElementPopup);
    activePopupMap.off("render", repositionElementPopup);
    activePopupMap.off("resize", handlePopupViewportResize);
    activePopupMap = null;
  }
  if (activePopupContainer) {
    activePopupContainer.remove();
    activePopupContainer = null;
  }
  activePopupAnnotationId = null;
  activePopupLngLat = null;
  activePopupViewportSize = null;
  activePopupLastStyle = null;
}

function computePopupPosition(
  map: maplibregl.Map,
  lngLat: maplibregl.LngLat,
  viewportSize?: { width: number; height: number },
): { left: number; top: number } | null {
  const point = map.project(lngLat);
  if (!isValidProjectedPoint(point)) return null;

  const { width, height } = viewportSize ?? measurePopupViewportSize(map);

  if (width > 0 && (point.x < 0 || point.x > width)) return null;
  if (height > 0 && (point.y < 0 || point.y > height)) return null;

  const boxWidth = 200;
  let left = point.x - boxWidth / 2;
  let top = point.y + 12;

  if (left < 10) left = 10;
  if (width > 0 && left + boxWidth > width - 10) left = Math.max(10, width - boxWidth - 10);
  if (height > 0 && top + 180 > height - 10) top = Math.max(10, point.y - 190);

  return { left, top };
}

function repositionElementPopup(): void {
  const map = activePopupMap ?? boundMap;
  if (!map || !activePopupContainer || !activePopupLngLat) return;
  if (!activePopupViewportSize) {
    activePopupViewportSize = measurePopupViewportSize(map);
  }
  const pos = computePopupPosition(map, activePopupLngLat, activePopupViewportSize);
  if (!pos) {
    if (!activePopupLastStyle || activePopupLastStyle.visible) {
      activePopupContainer.style.display = "none";
      activePopupLastStyle = { visible: false, left: 0, top: 0 };
    }
    return;
  }
  if (
    !activePopupLastStyle ||
    !activePopupLastStyle.visible ||
    activePopupLastStyle.left !== pos.left ||
    activePopupLastStyle.top !== pos.top
  ) {
    activePopupContainer.style.display = "";
    activePopupContainer.style.left = `${pos.left}px`;
    activePopupContainer.style.top = `${pos.top}px`;
    activePopupLastStyle = { visible: true, left: pos.left, top: pos.top };
  }
}

function showElementPopup(map: maplibregl.Map, lngLat: maplibregl.LngLat, feature: Feature): void {
  closeElementPopup();

  const props = (feature.properties as Record<string, unknown>) ?? {};
  const id = String(props.annotationId || feature.id);
  activePopupAnnotationId = id;
  activePopupLngLat = lngLat;
  const title = String(props.title || props.label || props.text || "Element");
  const description = props.description ? String(props.description) : "";
  const rawImageUrl =
    typeof props.imageUrl === "string" && props.imageUrl.trim()
      ? props.imageUrl.trim()
      : typeof props.iconUrl === "string"
        ? props.iconUrl.trim()
        : "";
  const imageUrl = normalizeAnnotationImageUrl(rawImageUrl) ?? "";

  activePopupViewportSize = measurePopupViewportSize(map);
  const pos = computePopupPosition(map, lngLat, activePopupViewportSize);
  activePopupLastStyle = pos
    ? { visible: true, left: pos.left, top: pos.top }
    : { visible: false, left: 0, top: 0 };

  const container = document.createElement("div");
  container.className = "geolibre-element-popup-card";
  container.style.cssText = `
    position: absolute;
    left: ${pos ? pos.left : 0}px;
    top: ${pos ? pos.top : 0}px;
    width: 200px;
    padding: 10px;
    z-index: 60;
    font-family: var(--font-sans);
    font-size: 12px;
    box-sizing: border-box;
  `;
  if (!pos) {
    container.style.display = "none";
  }

  const stopProp = (e: Event) => e.stopPropagation();
  container.addEventListener("mousedown", stopProp);
  container.addEventListener("mouseup", stopProp);
  container.addEventListener("click", stopProp);
  container.addEventListener("pointerdown", stopProp);

  const header = document.createElement("div");
  header.style.cssText =
    "display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px;";

  const titleEl = document.createElement("span");
  titleEl.style.cssText =
    "font-weight: 600; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 160px;";
  titleEl.textContent = title;
  header.appendChild(titleEl);

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.innerHTML =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
  closeBtn.style.cssText =
    "background: none; border: none; cursor: pointer; color: var(--geolibre-fg-muted, #6b7280); padding: 0;";
  closeBtn.onclick = (e) => {
    e.stopPropagation();
    closeElementPopup();
  };
  header.appendChild(closeBtn);
  container.appendChild(header);

  if (imageUrl) {
    const wrapper = document.createElement("div");
    wrapper.style.cssText =
      "width: 100%; max-height: 140px; border-radius: 6px; overflow: hidden; margin-bottom: 6px; background: var(--geolibre-bg-subtle, #f3f4f6); display: flex; align-items: center; justify-content: center;";

    const img = document.createElement("img");
    img.src = imageUrl;
    img.style.cssText = "width: 100%; max-height: 140px; object-fit: contain; display: block;";

    img.onerror = () => {
      wrapper.innerHTML = `
        <div style="padding: 12px; text-align: center; color: var(--geolibre-fg-muted, #6b7280); font-size: 11px; display: flex; flex-direction: column; align-items: center; gap: 4px;">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
          <span>Image preview unavailable</span>
        </div>
      `;
    };

    wrapper.appendChild(img);
    container.appendChild(wrapper);
  }

  if (description) {
    const desc = document.createElement("div");
    desc.style.cssText =
      "color: var(--geolibre-fg-muted, #4b5563); font-size: 11px; line-height: 1.4; word-break: break-word;";
    desc.textContent = description;
    container.appendChild(desc);
  }

  const canvasContainer = map.getCanvasContainer();
  canvasContainer.appendChild(container);
  activePopupContainer = container;
  activePopupMap = map;
  map.on("move", repositionElementPopup);
  map.on("render", repositionElementPopup);
  map.on("resize", handlePopupViewportResize);
  if (typeof ResizeObserver !== "undefined") {
    activePopupResizeObserver = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry && (entry.contentRect.width > 0 || entry.contentRect.height > 0)) {
        activePopupViewportSize = {
          width: entry.contentRect.width,
          height: entry.contentRect.height,
        };
      } else {
        activePopupViewportSize = null;
      }
      repositionElementPopup();
    });
    activePopupResizeObserver.observe(canvasContainer);
  }
}

const activeImageMarkers = new Map<string, AnnotationMarker>();
const activePinMarkers = new Map<string, AnnotationMarker>();
const activeStickyMarkers = new Map<string, AnnotationMarker>();
let elementMarkerUnsub: (() => void) | null = null;

interface MarkerDragController {
  map: maplibregl.Map;
  marker: AnnotationMarker;
  annotationId: string;
  coords: [number, number];
  onClick: () => void;
  suppressNextClick: boolean;
}

const markerDragControllers = new WeakMap<HTMLElement, MarkerDragController>();
const activeMarkerGestures = new Map<HTMLElement, () => void>();

function cancelMarkerGesture(container: HTMLElement): void {
  const cancel = activeMarkerGestures.get(container);
  if (cancel) {
    activeMarkerGestures.delete(container);
    cancel();
  }
}

function cancelAllMarkerGestures(): void {
  const cancels = Array.from(activeMarkerGestures.values());
  activeMarkerGestures.clear();
  for (const cancel of cancels) cancel();
}

const LABEL_PILL_STYLE =
  "background: var(--geolibre-bg, #fff); color: var(--geolibre-fg, #1f2937); font-family: system-ui, -apple-system, sans-serif; font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 10px; white-space: nowrap; max-width: 160px; overflow: hidden; text-overflow: ellipsis; box-shadow: 0 1px 4px rgba(0,0,0,0.18); border: 1px solid var(--geolibre-border, #d1d5db);";

function defaultPinSvgMarkup(pinColor: string, size?: number): string {
  const height = size ? Math.round(size * 1.15) : 42;
  const width = size ? Math.round((height * 28) / 42) : 28;
  return `<svg viewBox="0 0 24 36" width="${width}" height="${height}" fill="${pinColor}" stroke="#ffffff" stroke-width="1.5"><path d="M12 0C5.4 0 0 5.4 0 12c0 9 12 22 12 22s12-13 12-22C24 5.4 18.6 0 12 0z"/><circle cx="12" cy="11" r="4.5" fill="#ffffff" opacity="0.9"/></svg>`;
}

/**
 * Attach pointer-drag repositioning and click handling to a DOM annotation
 * marker. Re-calling on an already wired container updates its latest
 * coordinates and click handler without stacking event listeners.
 */
function ensureMarkerDrag(
  container: HTMLElement,
  map: maplibregl.Map,
  marker: AnnotationMarker,
  annotationId: string,
  coords: [number, number],
  onClick: () => void,
): void {
  const existing = markerDragControllers.get(container);
  if (existing) {
    existing.map = map;
    existing.marker = marker;
    existing.annotationId = annotationId;
    existing.coords = coords;
    existing.onClick = onClick;
    return;
  }

  const controller: MarkerDragController = {
    map,
    marker,
    annotationId,
    coords,
    onClick,
    suppressNextClick: false,
  };
  markerDragControllers.set(container, controller);

  container.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || activeTool !== null || movingAnnotationId !== null) return;
    e.stopPropagation();
  });

  container.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || activeTool !== null || movingAnnotationId !== null) return;
    if ((e.target as HTMLElement | null)?.closest(".geolibre-annotation-resize-handle")) return;
    if (activeMarkerGestures.has(container)) return;
    e.stopPropagation();

    const activePointerId = e.pointerId;
    const activeMap = controller.map;
    const rect = activeMap.getCanvasContainer().getBoundingClientRect();
    const projected = activeMap.project(controller.coords);
    const grabOffsetX = isValidProjectedPoint(projected)
      ? e.clientX - (rect.left + projected.x)
      : 0;
    const grabOffsetY = isValidProjectedPoint(projected) ? e.clientY - (rect.top + projected.y) : 0;
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    let dragging = false;
    let wasDragPanEnabled = false;
    let lastPos: Position | null = null;
    let ended = false;

    const restorePopupAndMarker = () => {
      controller.marker.setLngLat(controller.coords);
      if (activePopupAnnotationId === controller.annotationId) {
        activePopupLngLat = new maplibregl.LngLat(controller.coords[0], controller.coords[1]);
        repositionElementPopup();
      }
    };

    const teardown = (commit: boolean) => {
      if (ended) return;
      ended = true;
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", finishDrag);
      window.removeEventListener("pointercancel", finishDrag);
      if (activeMarkerGestures.get(container) === cancelGesture) {
        activeMarkerGestures.delete(container);
      }
      container.classList.remove("is-dragging");
      if (!dragging) return;
      if (
        wasDragPanEnabled &&
        activeTool !== "rectangle" &&
        activeTool !== "ellipse" &&
        activeTool !== "freehand"
      ) {
        (activeMap.dragPan as typeof activeMap.dragPan | undefined)?.enable();
      }
      if (commit) {
        controller.suppressNextClick = true;
        window.setTimeout(() => {
          controller.suppressNextClick = false;
        }, 0);
        if (lastPos) {
          moveElementTo(controller.annotationId, new maplibregl.LngLat(lastPos[0], lastPos[1]));
        } else {
          restorePopupAndMarker();
        }
      } else {
        restorePopupAndMarker();
      }
    };

    const cancelGesture = () => teardown(false);

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== activePointerId) return;
      if (!dragging) {
        if (
          Math.hypot(moveEvent.clientX - startClientX, moveEvent.clientY - startClientY) <
          MARKER_DRAG_THRESHOLD_PX
        ) {
          return;
        }
        dragging = true;
        container.classList.add("is-dragging");
        wasDragPanEnabled = Boolean(activeMap.dragPan?.isEnabled?.());
        if (wasDragPanEnabled) activeMap.dragPan.disable();
      }
      const nextRect = activeMap.getCanvasContainer().getBoundingClientRect();
      const targetX = moveEvent.clientX - nextRect.left - grabOffsetX;
      const targetY = moveEvent.clientY - nextRect.top - grabOffsetY;
      const unprojected = unprojectChecked(activeMap, targetX, targetY);
      if (!unprojected) return;
      lastPos = unprojected;
      controller.marker.setLngLat([unprojected[0], unprojected[1]]);
      if (activePopupAnnotationId === controller.annotationId) {
        activePopupLngLat = new maplibregl.LngLat(unprojected[0], unprojected[1]);
        repositionElementPopup();
      }
    };

    const finishDrag = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== activePointerId) return;
      teardown(endEvent.type === "pointerup");
    };

    activeMarkerGestures.set(container, cancelGesture);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", finishDrag);
    window.addEventListener("pointercancel", finishDrag);
  });

  container.onclick = (e) => {
    e.stopPropagation();
    if (controller.suppressNextClick) {
      controller.suppressNextClick = false;
      return;
    }
    controller.onClick();
  };
}

/**
 * Create a hover-visible corner resize handle that scales a custom image
 * annotation's `iconSize` live on drag and commits on release.
 */
function createCornerResizeHandle(
  map: maplibregl.Map,
  container: HTMLElement,
  imgEl: HTMLImageElement,
  annotationId: string,
  initialSize: number,
  minSize: number,
  maxSize: number,
): HTMLButtonElement {
  const handle = document.createElement("button");
  handle.type = "button";
  handle.className = "geolibre-annotation-resize-handle";
  const label = labels.dragToResize || "Drag to resize";
  handle.title = label;
  handle.setAttribute("aria-label", label);
  handle.addEventListener("click", (e) => {
    if (activeTool !== null || movingAnnotationId !== null) return;
    e.stopPropagation();
  });
  handle.addEventListener("mousedown", (e) => {
    if (activeTool !== null || movingAnnotationId !== null) return;
    e.stopPropagation();
  });
  handle.addEventListener("pointerdown", (e) => {
    if (
      e.button !== 0 ||
      activeTool !== null ||
      movingAnnotationId !== null ||
      activeMarkerGestures.has(container)
    ) {
      return;
    }
    e.stopPropagation();
    e.preventDefault();
    const activePointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    const startSize = clampAnnotationIconSize(
      parseFloat(imgEl.style.width) || initialSize,
      initialSize,
      minSize,
      maxSize,
    );
    let nextSize = startSize;
    let ended = false;
    const wasDragPanEnabled = Boolean(map.dragPan?.isEnabled?.());
    if (wasDragPanEnabled) map.dragPan.disable();
    container.classList.add("is-resizing");

    const teardown = (commit: boolean) => {
      if (ended) return;
      ended = true;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      if (activeMarkerGestures.get(container) === cancelGesture) {
        activeMarkerGestures.delete(container);
      }
      container.classList.remove("is-resizing");
      if (
        wasDragPanEnabled &&
        activeTool !== "rectangle" &&
        activeTool !== "ellipse" &&
        activeTool !== "freehand"
      ) {
        (map.dragPan as typeof map.dragPan | undefined)?.enable();
      }
      if (commit && nextSize !== startSize) {
        updateElementProps(annotationId, { iconSize: nextSize });
      } else {
        imgEl.style.width = `${startSize}px`;
        imgEl.style.height = `${startSize}px`;
      }
    };

    const cancelGesture = () => teardown(false);

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== activePointerId) return;
      const delta = Math.round((moveEvent.clientX - startX + (moveEvent.clientY - startY)) / 2);
      nextSize = Math.min(maxSize, Math.max(minSize, Math.round(startSize + delta)));
      imgEl.style.width = `${nextSize}px`;
      imgEl.style.height = `${nextSize}px`;
    };

    const onUp = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== activePointerId) return;
      teardown(endEvent.type === "pointerup");
    };

    activeMarkerGestures.set(container, cancelGesture);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  });
  return handle;
}

/** Sync all element HTML markers (pins, sticky notes, placed images). */
function syncAllElementMarkers(): void {
  ensureAnnotationIdBackfill();
  syncPinMarkers();
  syncStickyNoteMarkers();
  syncPlacedImageMarkers();
}

const markerVisualRenderKeys = new WeakMap<HTMLElement, string>();

const URL_FINGERPRINT_CACHE_MAX = 128;
const urlFingerprintCache = new Map<string, string>();

/** Compact FNV-1a fingerprint so marker DOM nodes never store multi-KB data URLs in dataset. */
function fingerprintUrl(url: string): string {
  const cached = urlFingerprintCache.get(url);
  if (cached !== undefined) return cached;
  let hash = 0x811c9dc5;
  for (let i = 0; i < url.length; i += 1) {
    hash ^= url.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const result = `${url.length}:${(hash >>> 0).toString(36)}`;
  if (urlFingerprintCache.size >= URL_FINGERPRINT_CACHE_MAX) {
    const oldest = urlFingerprintCache.keys().next().value;
    if (oldest !== undefined) urlFingerprintCache.delete(oldest);
  }
  urlFingerprintCache.set(url, result);
  return result;
}

// ---------------------------------------------------------------------------
// Pin markers — teardrop or custom image icon with attached label pill
// ---------------------------------------------------------------------------

function renderPinVisual(
  visualHost: HTMLElement,
  container: HTMLElement,
  map: maplibregl.Map,
  annotationId: string,
  pinColor: string,
  iconUrl: string,
  iconSize: number | undefined,
): void {
  const effectiveSize = clampAnnotationIconSize(
    iconSize,
    DEFAULT_PIN_ICON_SIZE,
    MIN_PIN_ICON_SIZE,
    MAX_PIN_ICON_SIZE,
  );
  const renderKey = iconUrl
    ? `img:${effectiveSize}:${fingerprintUrl(iconUrl)}`
    : `svg:${iconSize ?? "default"}:${pinColor}`;
  if (markerVisualRenderKeys.get(visualHost) === renderKey) return;
  markerVisualRenderKeys.set(visualHost, renderKey);
  visualHost.innerHTML = "";

  if (!iconUrl) {
    visualHost.innerHTML = defaultPinSvgMarkup(pinColor, iconSize);
    return;
  }

  const wrap = document.createElement("div");
  wrap.className = "pin-icon-wrap";
  wrap.style.cssText =
    "position: relative; display: inline-flex; align-items: center; justify-content: center;";

  const img = document.createElement("img");
  img.className = "pin-custom-icon";
  img.src = iconUrl;
  img.alt = "";
  img.draggable = false;
  img.style.cssText = `width: ${effectiveSize}px; height: ${effectiveSize}px; object-fit: contain; display: block; border-radius: 4px; pointer-events: none;`;
  img.onerror = () => {
    wrap.innerHTML = defaultPinSvgMarkup(pinColor);
  };
  wrap.appendChild(img);
  wrap.appendChild(
    createCornerResizeHandle(
      map,
      container,
      img,
      annotationId,
      effectiveSize,
      MIN_PIN_ICON_SIZE,
      MAX_PIN_ICON_SIZE,
    ),
  );
  visualHost.appendChild(wrap);
}

function syncPinMarkers(): void {
  const map = boundMap;
  if (!map) return;
  const store = useAppStore.getState();
  const features = store.layers
    .filter((layer) => isAnnotationLayer(layer) && layer.visible)
    .flatMap((layer) => (layer.geojson?.features as Feature[]) ?? []);

  const currentIds = new Set<string>();

  for (const f of features) {
    const props = (f.properties as Record<string, unknown>) ?? {};
    if (props.__annotation !== "pin") continue;

    const id = String(props.annotationId || f.id);
    const visible = props.visible !== false;
    const geom = f.geometry as { type: string; coordinates: [number, number] };
    if (!geom || geom.type !== "Point" || !Array.isArray(geom.coordinates)) continue;
    const coords = geom.coordinates;

    currentIds.add(id);

    if (!visible) {
      if (activePinMarkers.has(id)) {
        const removed = activePinMarkers.get(id)!;
        cancelMarkerGesture(removed.getElement());
        removed.remove();
        activePinMarkers.delete(id);
      }
      if (activePopupAnnotationId === id) {
        closeElementPopup();
      }
      continue;
    }

    const rawColor = String(props.pinColor || props["text-color"] || "#ef4444");
    const pinColor = isValidColor(rawColor) ? rawColor : "#ef4444";
    const rawIconUrl = typeof props.iconUrl === "string" ? props.iconUrl.trim() : "";
    const iconUrl = normalizeAnnotationImageUrl(rawIconUrl) ?? "";
    const explicitSize =
      typeof props.iconSize === "number" && Number.isFinite(props.iconSize)
        ? clampAnnotationIconSize(
            props.iconSize,
            DEFAULT_PIN_ICON_SIZE,
            MIN_PIN_ICON_SIZE,
            MAX_PIN_ICON_SIZE,
          )
        : undefined;
    const pinTitle = String(props.title || "").trim();

    if (!activePinMarkers.has(id)) {
      const container = document.createElement("div");
      container.className = "geolibre-pin-marker";
      container.style.cssText =
        "display: flex; flex-direction: column; align-items: center; cursor: grab; user-select: none; filter: drop-shadow(0 2px 4px rgba(0,0,0,0.3));";

      const pinVisual = document.createElement("div");
      pinVisual.className = "pin-svg-container";
      pinVisual.style.cssText = "display: flex; line-height: 0;";
      renderPinVisual(pinVisual, container, map, id, pinColor, iconUrl, explicitSize);
      container.appendChild(pinVisual);

      const titleEl = document.createElement("div");
      titleEl.className = "pin-title";
      titleEl.style.cssText = `${LABEL_PILL_STYLE} margin-top: ${iconUrl ? "3px" : "-6px"};`;
      titleEl.textContent = pinTitle;
      titleEl.hidden = !pinTitle;
      container.appendChild(titleEl);

      const marker = createAnnotationMarker(map, {
        element: container,
        anchor: "bottom",
      }).setLngLat(coords as [number, number]);

      ensureMarkerDrag(container, map, marker, id, coords, () => {
        showElementPopup(map, new maplibregl.LngLat(coords[0], coords[1]), f);
      });

      activePinMarkers.set(id, marker);
    } else {
      const marker = activePinMarkers.get(id)!;
      const container = marker.getElement();
      if (!container.classList.contains("is-dragging")) {
        marker.setLngLat(coords as [number, number]);
      }
      const pinVisual = container.querySelector<HTMLElement>(".pin-svg-container");
      if (pinVisual) {
        renderPinVisual(pinVisual, container, map, id, pinColor, iconUrl, explicitSize);
      }
      const titleEl = container.querySelector(".pin-title");
      if (titleEl instanceof HTMLElement) {
        titleEl.style.marginTop = iconUrl ? "3px" : "-6px";
        titleEl.textContent = pinTitle;
        titleEl.hidden = !pinTitle;
      }
      ensureMarkerDrag(container, map, marker, id, coords, () => {
        showElementPopup(map, new maplibregl.LngLat(coords[0], coords[1]), f);
      });
    }

    if (activePopupAnnotationId === id) {
      showElementPopup(map, new maplibregl.LngLat(coords[0], coords[1]), f);
    }
  }

  for (const [id, marker] of activePinMarkers.entries()) {
    if (!currentIds.has(id)) {
      cancelMarkerGesture(marker.getElement());
      marker.remove();
      activePinMarkers.delete(id);
      if (activePopupAnnotationId === id) {
        closeElementPopup();
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Sticky note markers — colored card with title + body, screen-space sized
// ---------------------------------------------------------------------------

function syncStickyNoteMarkers(): void {
  const map = boundMap;
  if (!map) return;
  const store = useAppStore.getState();
  const features = store.layers
    .filter((layer) => isAnnotationLayer(layer) && layer.visible)
    .flatMap((layer) => (layer.geojson?.features as Feature[]) ?? []);

  const currentIds = new Set<string>();

  for (const f of features) {
    const props = (f.properties as Record<string, unknown>) ?? {};
    if (props.__annotation !== "sticky_note") continue;

    const id = String(props.annotationId || f.id);
    const visible = props.visible !== false;
    const geom = f.geometry as { type: string; coordinates: [number, number] };
    if (!geom || geom.type !== "Point" || !Array.isArray(geom.coordinates)) continue;
    const coords = geom.coordinates;

    currentIds.add(id);

    if (!visible) {
      if (activeStickyMarkers.has(id)) {
        activeStickyMarkers.get(id)!.remove();
        activeStickyMarkers.delete(id);
      }
      if (activePopupAnnotationId === id) {
        closeElementPopup();
      }
      continue;
    }

    const rawBgColor = String(props.fill || "#fbbf24");
    const bgColor = isValidColor(rawBgColor) ? rawBgColor : "#fbbf24";
    // Derive readable text color: dark text on light backgrounds, white on dark.
    const textColor = isLightColor(bgColor) ? "#1f2937" : "#ffffff";

    if (!activeStickyMarkers.has(id)) {
      const container = document.createElement("div");
      container.className = "geolibre-sticky-note-marker";
      container.style.cssText = `
        min-width: 100px; max-width: 180px; padding: 8px 10px;
        background: ${bgColor}; color: ${textColor};
        border-radius: 6px;
        box-shadow: 0 3px 10px rgba(0,0,0,0.2), 0 1px 3px rgba(0,0,0,0.12);
        cursor: pointer; user-select: none;
        font-family: system-ui, -apple-system, sans-serif;
        border: 1px solid rgba(0,0,0,0.08);
      `;

      const titleEl = document.createElement("div");
      titleEl.className = "sticky-title";
      titleEl.style.cssText =
        "font-size: 12px; font-weight: 700; margin-bottom: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;";
      titleEl.textContent = String(props.title || "Note");
      container.appendChild(titleEl);

      const bodyText = String(props.description || "");
      const bodyEl = document.createElement("div");
      bodyEl.className = "sticky-body";
      bodyEl.style.cssText =
        "font-size: 11px; line-height: 1.35; word-break: break-word; opacity: 0.85; max-height: 60px; overflow: hidden;";
      bodyEl.textContent = bodyText;
      bodyEl.style.display = bodyText ? "block" : "none";
      container.appendChild(bodyEl);

      // Small anchor triangle at the bottom pointing down.
      const anchor = document.createElement("div");
      anchor.className = "sticky-anchor";
      anchor.style.cssText = `
        position: absolute; bottom: -6px; left: 50%; transform: translateX(-50%);
        width: 0; height: 0;
        border-left: 6px solid transparent; border-right: 6px solid transparent;
        border-top: 6px solid ${bgColor};
      `;
      container.style.position = "relative";
      container.appendChild(anchor);

      container.onclick = (e) => {
        e.stopPropagation();
        showElementPopup(map, new maplibregl.LngLat(coords[0], coords[1]), f);
      };

      const marker = createAnnotationMarker(map, {
        element: container,
        anchor: "bottom",
      }).setLngLat(coords as [number, number]);

      activeStickyMarkers.set(id, marker);
    } else {
      const marker = activeStickyMarkers.get(id)!;
      marker.setLngLat(coords as [number, number]);
      const container = marker.getElement();
      container.style.background = bgColor;
      container.style.color = textColor;

      const titleEl = container.querySelector(".sticky-title");
      if (titleEl) {
        titleEl.textContent = String(props.title || "Note");
      }

      const bodyText = String(props.description || "");
      const bodyEl = container.querySelector<HTMLElement>(".sticky-body");
      if (bodyEl) {
        bodyEl.textContent = bodyText;
        bodyEl.style.display = bodyText ? "block" : "none";
      }

      const anchor = container.querySelector<HTMLElement>(".sticky-anchor");
      if (anchor) {
        anchor.style.borderTopColor = bgColor;
      }

      container.onclick = (e) => {
        e.stopPropagation();
        showElementPopup(map, new maplibregl.LngLat(coords[0], coords[1]), f);
      };
    }

    if (activePopupAnnotationId === id) {
      showElementPopup(map, new maplibregl.LngLat(coords[0], coords[1]), f);
    }
  }

  for (const [id, marker] of activeStickyMarkers.entries()) {
    if (!currentIds.has(id)) {
      marker.remove();
      activeStickyMarkers.delete(id);
      if (activePopupAnnotationId === id) {
        closeElementPopup();
      }
    }
  }
}

/** Rough light/dark heuristic for choosing readable text on a background. */
function isLightColor(hex: string): boolean {
  const c = hex.replace("#", "");
  if (c.length < 6) return true;
  const r = parseInt(c.slice(0, 2), 16);
  const g = parseInt(c.slice(2, 4), 16);
  const b = parseInt(c.slice(4, 6), 16);
  // Perceived luminance (sRGB).
  return r * 0.299 + g * 0.587 + b * 0.114 > 150;
}

function isValidColor(color: string): boolean {
  if (!color) return false;
  if (/^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(color)) return true;
  if (/^rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*(?:,\s*(?:\d+(?:\.\d+)?|\.\d+)\s*)?\)$/.test(color))
    return true;
  if (/^hsla?\(\s*\d+\s*,\s*\d+%\s*,\s*\d+%\s*(?:,\s*(?:\d+(?:\.\d+)?|\.\d+)\s*)?\)$/.test(color))
    return true;
  return /^[a-zA-Z]{3,20}$/.test(color);
}

// ---------------------------------------------------------------------------
// Placed image markers — actual image icon (point) + optional attached label
// ---------------------------------------------------------------------------

function renderPlacedImageVisual(
  visualHost: HTMLElement,
  container: HTMLElement,
  map: maplibregl.Map,
  annotationId: string,
  imageUrl: string,
  iconSize: number,
  isExtent: boolean,
  hasLabel: boolean,
): void {
  const renderKey = isExtent
    ? `extent:${hasLabel ? "label" : "handle"}`
    : `img:${iconSize}:${fingerprintUrl(imageUrl)}`;
  if (markerVisualRenderKeys.get(visualHost) === renderKey) return;
  markerVisualRenderKeys.set(visualHost, renderKey);
  visualHost.innerHTML = "";
  if (isExtent) {
    if (hasLabel) {
      visualHost.style.display = "none";
      return;
    }
    visualHost.style.display = "flex";
    const handle = document.createElement("div");
    handle.className = "geolibre-extent-anchor-handle";
    handle.innerHTML =
      '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 9 2 12 5 15"/><polyline points="9 5 12 2 15 5"/><polyline points="15 19 12 22 9 19"/><polyline points="19 9 22 12 19 15"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="12" y1="2" x2="12" y2="22"/></svg>';
    visualHost.appendChild(handle);
    return;
  }
  visualHost.style.display = "flex";

  const wrap = document.createElement("div");
  wrap.className = "placed-image-wrap";
  wrap.style.cssText =
    "position: relative; display: inline-flex; align-items: center; justify-content: center;";

  const img = document.createElement("img");
  img.className = "placed-image-img";
  img.src = imageUrl;
  img.alt = "";
  img.draggable = false;
  img.style.cssText = `width: ${iconSize}px; height: ${iconSize}px; object-fit: contain; display: block; border-radius: 4px; pointer-events: none;`;
  img.onerror = () => {
    wrap.innerHTML = `<div style="display:inline-flex;align-items:center;justify-content:center;width:${iconSize}px;height:${iconSize}px;border-radius:8px;background:var(--geolibre-bg,#fff);border:1px solid var(--geolibre-border,#d1d5db);color:#3b82f6;">${TOOL_ICONS.placed_image}</div>`;
  };
  wrap.appendChild(img);
  wrap.appendChild(
    createCornerResizeHandle(
      map,
      container,
      img,
      annotationId,
      iconSize,
      MIN_PLACED_IMAGE_SIZE,
      MAX_PLACED_IMAGE_SIZE,
    ),
  );
  visualHost.appendChild(wrap);
}

function syncPlacedImageMarkers(): void {
  const map = boundMap;
  if (!map) return;
  const store = useAppStore.getState();
  const features = store.layers
    .filter((layer) => isAnnotationLayer(layer) && layer.visible)
    .flatMap((layer) => (layer.geojson?.features as Feature[]) ?? []);

  const currentIds = new Set<string>();

  for (const f of features) {
    const props = (f.properties as Record<string, unknown>) ?? {};
    if (props.__annotation !== "placed_image") continue;

    const isExtent = props.placementMode === "extent";
    const rawImageUrl = typeof props.imageUrl === "string" ? props.imageUrl.trim() : "";
    const imageUrl = normalizeAnnotationImageUrl(rawImageUrl) ?? "";
    if (!isExtent && !imageUrl) continue;

    const mapLabel =
      typeof props.label === "string" ? props.label.trim() : String(props.title || "").trim();

    const id = String(props.annotationId || f.id);
    const visible = props.visible !== false;
    const geom = f.geometry as { type: string; coordinates: [number, number] };
    if (!geom || geom.type !== "Point" || !Array.isArray(geom.coordinates)) continue;
    const coords = geom.coordinates;

    currentIds.add(id);

    if (!visible) {
      if (activeImageMarkers.has(id)) {
        const removed = activeImageMarkers.get(id)!;
        cancelMarkerGesture(removed.getElement());
        removed.remove();
        activeImageMarkers.delete(id);
      }
      if (activePopupAnnotationId === id) {
        closeElementPopup();
      }
      continue;
    }

    const iconSize = clampAnnotationIconSize(
      props.iconSize,
      DEFAULT_PLACED_IMAGE_SIZE,
      MIN_PLACED_IMAGE_SIZE,
      MAX_PLACED_IMAGE_SIZE,
    );

    if (!activeImageMarkers.has(id)) {
      const container = document.createElement("div");
      container.className = "geolibre-placed-image-marker";
      container.style.cssText =
        "display: flex; flex-direction: column; align-items: center; cursor: grab; user-select: none; filter: drop-shadow(0 2px 4px rgba(0,0,0,0.3));";

      const visualHost = document.createElement("div");
      visualHost.className = "placed-image-visual";
      visualHost.style.cssText = "display: flex; line-height: 0;";
      renderPlacedImageVisual(
        visualHost,
        container,
        map,
        id,
        imageUrl,
        iconSize,
        isExtent,
        Boolean(mapLabel),
      );
      container.appendChild(visualHost);

      const labelEl = document.createElement("div");
      labelEl.className = "image-title pin-title";
      labelEl.style.cssText = `${LABEL_PILL_STYLE} margin-top: ${isExtent ? "0px" : "3px"};`;
      labelEl.textContent = mapLabel;
      labelEl.hidden = !mapLabel;
      container.appendChild(labelEl);

      const marker = createAnnotationMarker(map, {
        element: container,
        anchor: isExtent ? "center" : "bottom",
      }).setLngLat(coords as [number, number]);

      ensureMarkerDrag(container, map, marker, id, coords, () => {
        showElementPopup(map, new maplibregl.LngLat(coords[0], coords[1]), f);
      });

      activeImageMarkers.set(id, marker);
    } else {
      const marker = activeImageMarkers.get(id)!;
      const container = marker.getElement();
      if (!container.classList.contains("is-dragging")) {
        marker.setLngLat(coords as [number, number]);
      }
      const visualHost = container.querySelector<HTMLElement>(".placed-image-visual");
      if (visualHost) {
        renderPlacedImageVisual(
          visualHost,
          container,
          map,
          id,
          imageUrl,
          iconSize,
          isExtent,
          Boolean(mapLabel),
        );
      }
      const labelEl = container.querySelector<HTMLElement>(".image-title");
      if (labelEl) {
        labelEl.style.marginTop = isExtent ? "0px" : "3px";
        labelEl.textContent = mapLabel;
        labelEl.hidden = !mapLabel;
      }
      ensureMarkerDrag(container, map, marker, id, coords, () => {
        showElementPopup(map, new maplibregl.LngLat(coords[0], coords[1]), f);
      });
    }

    if (activePopupAnnotationId === id) {
      showElementPopup(map, new maplibregl.LngLat(coords[0], coords[1]), f);
    }
  }

  for (const [id, marker] of activeImageMarkers.entries()) {
    if (!currentIds.has(id)) {
      cancelMarkerGesture(marker.getElement());
      marker.remove();
      activeImageMarkers.delete(id);
      if (activePopupAnnotationId === id) {
        closeElementPopup();
      }
    }
  }
}

function clearAllElementMarkers(): void {
  cancelAllMarkerGestures();
  for (const marker of activeImageMarkers.values()) marker.remove();
  activeImageMarkers.clear();
  for (const marker of activePinMarkers.values()) marker.remove();
  activePinMarkers.clear();
  for (const marker of activeStickyMarkers.values()) marker.remove();
  activeStickyMarkers.clear();
}

/**
 * The map canvas, or nothing once the map is gone. Deactivation on a renderer
 * swap runs after the old map is torn down, and a removed mapbox-gl map has
 * no canvas any more (`getCanvas()` returns `undefined` despite its type).
 */
function liveCanvas(map: maplibregl.Map): HTMLCanvasElement | undefined {
  return map.getCanvas() as HTMLCanvasElement | undefined;
}

function bindMap(map: maplibregl.Map): void {
  if (boundMap === map) return;
  unbindMap();
  boundMap = map;
  map.on("click", handleClick);
  map.on("mousedown", handleMouseDown);
  map.on("mousemove", handleMouseMove);
  map.on("mouseup", handleMouseUp);
  window.addEventListener("mouseup", handleWindowMouseUp);
  map.getCanvas().addEventListener("keydown", handleKeyDown, { capture: true });
  elementMarkerUnsub = useAppStore.subscribe((state, previous) => {
    if (state.layers !== previous.layers) {
      syncAllElementMarkers();
    }
  });
  syncAllElementMarkers();
}

function handleWindowMouseUp(): void {
  if (!isDragging) return;
  isDragging = false;
  dragStart = null;
  freehandPath = [];
  if (boundMap) clearPreview(boundMap);
}

function unbindMap(): void {
  const map = boundMap;
  elementMarkerUnsub?.();
  elementMarkerUnsub = null;
  clearAllElementMarkers();
  closeElementPopup();
  closeElementDialog();
  if (!map) return;
  map.off("click", handleClick);
  map.off("mousedown", handleMouseDown);
  map.off("mousemove", handleMouseMove);
  map.off("mouseup", handleMouseUp);
  window.removeEventListener("mouseup", handleWindowMouseUp);
  const canvas = liveCanvas(map);
  canvas?.removeEventListener("keydown", handleKeyDown, {
    capture: true,
  });
  // Handlers are gone with the map as well.
  (map.dragPan as typeof map.dragPan | undefined)?.enable();
  if (canvas) canvas.style.cursor = "";
  clearPreview(map);
  boundMap = null;
}

function handleKeyDown(event: KeyboardEvent): void {
  if (event.key !== "Escape") return;
  if (movingAnnotationId) {
    movingAnnotationId = null;
    if (boundMap) boundMap.getCanvas().style.cursor = activeTool ? "crosshair" : "";
    return;
  }
  if (activeTextInput) {
    cancelTextInput();
    return;
  }
  if (arrowStart || isDragging) {
    resetDrawState();
    if (boundMap) clearPreview(boundMap);
    return;
  }
  setActiveTool(null);
}

function resetDrawState(): void {
  arrowStart = null;
  dragStart = null;
  freehandPath = [];
  isDragging = false;
}

// ---------------------------------------------------------------------------
// Pointer handlers
// ---------------------------------------------------------------------------

let activeElementDialog: HTMLElement | null = null;

function closeElementDialog(): void {
  if (activeElementDialog) {
    activeElementDialog.remove();
    activeElementDialog = null;
  }
  setActiveTool(null);
}

interface ElementDialogData {
  title: string;
  description: string;
  label?: string;
  imageUrl?: string;
  overlayImageUrl?: string;
  targetAnnotationLayerId?: string | null;
  iconUrl?: string;
  iconSize?: number;
  color?: string;
  placementMode?: "point" | "extent";
}

const UPLOAD_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';

interface ImageUploadWidgetOptions {
  labelText: string;
  initialUrl?: string;
  initialFileName?: string;
  initialError?: string | null;
  initialPending?: boolean;
  generationRef?: { current: number };
  maxSide: number;
  allowUrlInput?: boolean;
  urlPlaceholder?: string;
  allowRemove?: boolean;
  onChange?: (nextUrl: string, fileName?: string) => void;
  onPendingChange?: (pending: boolean) => void;
  onErrorChange?: (message: string | null) => void;
}

interface ImageUploadWidget {
  root: HTMLElement;
  getValue: () => string;
  getFileName: () => string;
  isPending: () => boolean;
  setError: (message: string | null) => void;
  focusInput: () => void;
}

function createImageUploadWidget(options: ImageUploadWidgetOptions): ImageUploadWidget {
  let uploadedUrl = "";
  let uploadedName = "";
  let urlValue = "";
  let pending = Boolean(options.initialPending);
  if (options.initialUrl) {
    const trimmed = options.initialUrl.trim();
    if (trimmed.startsWith("data:")) {
      uploadedUrl = trimmed;
      uploadedName = options.initialFileName || labels.uploadedImage || "Uploaded image";
    } else {
      urlValue = trimmed;
    }
  }
  const generationRef = options.generationRef ?? { current: 0 };

  const setPending = (nextPending: boolean, forceNotify = false): void => {
    if (!forceNotify && pending === nextPending) return;
    pending = nextPending;
    options.onPendingChange?.(pending);
  };

  const root = document.createElement("div");
  root.className = "geolibre-annotation-image-field";
  root.style.cssText = "display: flex; flex-direction: column; gap: 5px; margin-bottom: 8px;";

  const headerRow = document.createElement("div");
  headerRow.style.cssText =
    "display: flex; align-items: center; justify-content: space-between; gap: 6px;";

  const fieldLabel = document.createElement("span");
  fieldLabel.style.cssText =
    "font-size: 11px; font-weight: 500; color: var(--geolibre-fg-muted, #6b7280);";
  fieldLabel.textContent = options.labelText;
  headerRow.appendChild(fieldLabel);

  const uploadBtn = document.createElement("button");
  uploadBtn.type = "button";
  uploadBtn.className = "geolibre-annotation-upload-btn";
  uploadBtn.style.cssText =
    "display: inline-flex; align-items: center; gap: 4px; padding: 3px 8px; border-radius: 5px; border: 1px solid var(--geolibre-border, #d1d5db); background: var(--geolibre-bg-subtle, #f3f4f6); color: var(--geolibre-fg, inherit); font-size: 11px; font-weight: 500; cursor: pointer;";

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.className = "geolibre-annotation-file-input";
  fileInput.accept = ANNOTATION_IMAGE_ACCEPT;
  fileInput.style.display = "none";
  fileInput.setAttribute("aria-hidden", "true");
  fileInput.tabIndex = -1;

  uploadBtn.onclick = (e) => {
    e.stopPropagation();
    fileInput.click();
  };
  headerRow.append(uploadBtn, fileInput);
  root.appendChild(headerRow);

  const previewRow = document.createElement("div");
  previewRow.className = "geolibre-annotation-image-preview";
  previewRow.style.cssText =
    "display: flex; align-items: center; gap: 8px; padding: 5px 6px; border-radius: 6px; border: 1px solid var(--geolibre-border, #d1d5db); background: var(--geolibre-bg-subtle, #f9fafb);";

  const thumb = document.createElement("img");
  thumb.alt = "";
  thumb.style.cssText =
    "width: 28px; height: 28px; object-fit: contain; border-radius: 4px; flex: 0 0 28px; background: var(--geolibre-bg, #fff);";
  const previewName = document.createElement("span");
  previewName.style.cssText =
    "flex: 1; min-width: 0; font-size: 11px; color: var(--geolibre-fg, inherit); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;";
  previewRow.append(thumb, previewName);

  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "geolibre-annotation-remove-image";
  const removeLabel = labels.removeImage || "Remove image";
  removeBtn.title = removeLabel;
  removeBtn.setAttribute("aria-label", removeLabel);
  removeBtn.innerHTML =
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
  removeBtn.style.cssText =
    "border: none; background: none; cursor: pointer; color: var(--geolibre-fg-muted, #6b7280); padding: 2px; display: inline-flex; align-items: center;";
  if (options.allowRemove !== false) {
    previewRow.appendChild(removeBtn);
  }
  root.appendChild(previewRow);

  let urlInput: HTMLInputElement | null = null;
  if (options.allowUrlInput) {
    urlInput = document.createElement("input");
    urlInput.type = "text";
    urlInput.className = "geolibre-annotation-url-input";
    urlInput.value = urlValue;
    urlInput.placeholder = options.urlPlaceholder ?? "https://example.com/image.png";
    urlInput.style.cssText =
      "width: 100%; box-sizing: border-box; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--geolibre-border, #d1d5db); background: var(--geolibre-bg, #fff); color: var(--geolibre-fg, inherit); font-size: 12px;";
    root.appendChild(urlInput);
  }

  const errorEl = document.createElement("div");
  errorEl.setAttribute("role", "alert");
  errorEl.style.cssText = "font-size: 11px; color: hsl(var(--destructive));";
  errorEl.hidden = true;
  root.appendChild(errorEl);

  const getValue = (): string => uploadedUrl || urlValue.trim();

  const setError = (message: string | null): void => {
    if (message) {
      errorEl.textContent = message;
      errorEl.hidden = false;
      if (urlInput) urlInput.style.borderColor = "hsl(var(--destructive))";
    } else {
      errorEl.textContent = "";
      errorEl.hidden = true;
      if (urlInput) urlInput.style.borderColor = "";
    }
    options.onErrorChange?.(message);
  };

  if (options.initialError) {
    errorEl.textContent = options.initialError;
    errorEl.hidden = false;
    if (urlInput) urlInput.style.borderColor = "hsl(var(--destructive))";
  }

  const syncUi = (): void => {
    const active = getValue();
    const hasValue = Boolean(active);
    const btnText = hasValue
      ? labels.replaceImage || "Replace image"
      : labels.uploadImage || "Upload image";
    uploadBtn.innerHTML = UPLOAD_ICON_SVG;
    const btnTextEl = document.createElement("span");
    btnTextEl.textContent = btnText;
    uploadBtn.appendChild(btnTextEl);

    const safeActive = normalizeAnnotationImageUrl(active);
    if (safeActive) {
      thumb.src = safeActive;
      previewName.textContent = uploadedUrl
        ? uploadedName || labels.uploadedImage || "Uploaded image"
        : safeActive;
      previewRow.style.display = "flex";
    } else {
      thumb.removeAttribute("src");
      previewRow.style.display = "none";
    }
  };

  removeBtn.onclick = (e) => {
    e.stopPropagation();
    generationRef.current += 1;
    setError(null);
    setPending(false, true);
    uploadedUrl = "";
    uploadedName = "";
    urlValue = "";
    if (urlInput) urlInput.value = "";
    syncUi();
    options.onChange?.("");
  };

  if (urlInput) {
    urlInput.oninput = () => {
      generationRef.current += 1;
      setError(null);
      setPending(false, true);
      uploadedUrl = "";
      uploadedName = "";
      urlValue = urlInput!.value.trim();
      syncUi();
      options.onChange?.(getValue());
    };
  }

  fileInput.onchange = () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    const generation = ++generationRef.current;
    setError(null);
    setPending(true);
    void readAnnotationImageFile(file, { maxSide: options.maxSide })
      .then((dataUrl) => {
        if (generation !== generationRef.current) return;
        uploadedUrl = dataUrl;
        uploadedName = file.name;
        urlValue = "";
        if (urlInput) urlInput.value = "";
        syncUi();
        options.onChange?.(dataUrl, file.name);
        setPending(false);
      })
      .catch(() => {
        if (generation !== generationRef.current) return;
        setError(labels.imageUploadError || "Unsupported or invalid image file.");
        setPending(false);
      });
  };

  syncUi();

  return {
    root,
    getValue,
    getFileName: () => uploadedName,
    isPending: () => pending,
    setError,
    focusInput: () => {
      if (urlInput) urlInput.focus();
      else uploadBtn.focus();
    },
  };
}

function createSizeSliderRow(
  labelText: string,
  initialValue: number,
  min: number,
  max: number,
  step: number,
  unit: string,
  onChange: (value: number) => void,
): { row: HTMLElement; getValue: () => number; setValue: (v: number) => void } {
  let current = initialValue;
  const row = document.createElement("div");
  row.className = "geolibre-annotation-size-row";
  row.style.cssText = "display: flex; align-items: center; gap: 8px; margin-bottom: 8px;";

  const labelEl = document.createElement("span");
  labelEl.style.cssText =
    "font-size: 11px; font-weight: 500; color: var(--geolibre-fg-muted, #6b7280); white-space: nowrap;";
  labelEl.textContent = labelText;

  const slider = document.createElement("input");
  slider.type = "range";
  slider.min = String(min);
  slider.max = String(max);
  slider.step = String(step);
  slider.value = String(initialValue);
  slider.style.cssText = "flex: 1; min-width: 0; cursor: pointer;";

  const readout = document.createElement("span");
  readout.style.cssText =
    "font-size: 11px; font-variant-numeric: tabular-nums; color: var(--geolibre-fg-muted, #6b7280); min-width: 38px; text-align: right;";
  readout.textContent = `${initialValue}${unit}`;

  slider.oninput = () => {
    current = Number(slider.value) || initialValue;
    readout.textContent = `${current}${unit}`;
    onChange(current);
  };

  row.append(labelEl, slider, readout);
  return {
    row,
    getValue: () => current,
    setValue: (v: number) => {
      current = v;
      slider.value = String(v);
      readout.textContent = `${v}${unit}`;
    },
  };
}

function openElementDialog(
  event: maplibregl.MapMouseEvent,
  type: "pin" | "sticky_note" | "placed_image",
  onSubmit: (data: ElementDialogData) => void,
): void {
  const map = boundMap;
  if (!map) return;
  closeElementDialog();

  const container = document.createElement("div");
  container.className = "geolibre-annotation-dialog";

  const stopProp = (e: Event) => e.stopPropagation();
  container.addEventListener("mousedown", stopProp);
  container.addEventListener("mouseup", stopProp);
  container.addEventListener("click", stopProp);
  container.addEventListener("dblclick", stopProp);
  container.addEventListener("pointerdown", stopProp);
  container.addEventListener("pointerup", stopProp);

  const canvasRect = map.getCanvasContainer().getBoundingClientRect();
  const boxWidth = 280;
  const boxHeight = type === "sticky_note" ? 250 : 360;
  let left = event.point.x + 10;
  let top = event.point.y + 10;
  if (left + boxWidth > canvasRect.width) left = Math.max(10, event.point.x - boxWidth - 10);
  if (top + boxHeight > canvasRect.height) {
    top = Math.max(
      10,
      Math.min(event.point.y - boxHeight - 10, canvasRect.height - boxHeight - 10),
    );
  }

  container.style.cssText = `
    position: absolute;
    left: ${left}px;
    top: ${top}px;
    width: ${boxWidth}px;
    max-height: calc(100% - 20px);
    overflow-y: auto;
    padding: 12px;
    z-index: 50;
    font-family: var(--font-sans);
    font-size: 13px;
    box-sizing: border-box;
  `;

  const typeTitles = {
    pin: labels.tools.pin || "Add Pin",
    sticky_note: labels.tools.sticky_note || "Add Sticky Note",
    placed_image: labels.tools.placed_image || "Add Placed Image",
  };

  const header = document.createElement("div");
  header.style.cssText =
    "display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; font-weight: 600;";
  header.textContent = typeTitles[type];

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.innerHTML =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
  closeBtn.style.cssText =
    "background: none; border: none; cursor: pointer; color: var(--geolibre-fg-muted, #6b7280); padding: 2px;";
  closeBtn.onclick = (e) => {
    e.stopPropagation();
    closeElementDialog();
  };
  header.appendChild(closeBtn);
  container.appendChild(header);

  const defaultTitle =
    type === "pin" ? "Pin 1" : type === "sticky_note" ? "Sticky Note" : "Placed Image";

  const titleLabel = document.createElement("label");
  titleLabel.style.cssText =
    "display: block; font-size: 11px; font-weight: 500; margin-bottom: 3px; color: var(--geolibre-fg-muted, #6b7280);";
  titleLabel.textContent = type === "pin" ? labels.pinTitlePrompt : labels.titlePrompt;
  container.appendChild(titleLabel);

  const titleInput = document.createElement("input");
  titleInput.type = "text";
  titleInput.value = defaultTitle;
  titleInput.style.cssText =
    "width: 100%; box-sizing: border-box; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--geolibre-border, #d1d5db); background: var(--geolibre-bg-subtle, #f9fafb); color: inherit; font-size: 12px; margin-bottom: 8px;";
  let titleEditedByUser = false;
  titleInput.addEventListener("input", () => {
    titleEditedByUser = true;
  });
  container.appendChild(titleInput);

  let descInput: HTMLTextAreaElement | null = null;
  let labelInput: HTMLInputElement | null = null;
  let imageWidget: ImageUploadWidget | null = null;
  let sizeControl: ReturnType<typeof createSizeSliderRow> | null = null;
  let placementMode: "point" | "extent" = "point";
  let selectedColor = strokeColor;

  const colorRow = document.createElement("div");
  colorRow.style.cssText =
    "display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px;";
  const colorLabel = document.createElement("span");
  colorLabel.style.cssText =
    "font-size: 11px; font-weight: 500; color: var(--geolibre-fg-muted, #6b7280);";
  colorLabel.textContent = labels.editorColor;
  colorRow.appendChild(colorLabel);

  const colorInput = document.createElement("input");
  colorInput.type = "color";
  colorInput.value = selectedColor;
  colorInput.style.cssText =
    "width: 28px; height: 24px; border: none; background: none; cursor: pointer;";
  colorInput.oninput = () => {
    selectedColor = colorInput.value;
  };
  colorRow.appendChild(colorInput);

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.textContent = labels.saveElement;
  saveBtn.style.cssText =
    "padding: 5px 10px; border-radius: 6px; border: none; background: var(--geolibre-primary); color: hsl(var(--primary-foreground)); font-size: 12px; font-weight: 500; cursor: pointer;";

  let savingAsync = false;
  const syncSaveDisabled = () => {
    const busy = savingAsync || Boolean(imageWidget?.isPending());
    saveBtn.disabled = busy;
    saveBtn.style.opacity = busy ? "0.6" : "";
    saveBtn.style.cursor = busy ? "not-allowed" : "pointer";
  };

  if (type === "placed_image") {
    // Placement mode toggle: point (marker) vs extent (corner-pinned overlay).
    const modeRow = document.createElement("div");
    modeRow.style.cssText = "display: flex; gap: 4px; margin-bottom: 8px;";
    const makeToggle = (btnLabel: string, mode: "point" | "extent") => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = btnLabel;
      btn.dataset.mode = mode;
      btn.style.cssText = `flex: 1; padding: 5px 0; border-radius: 6px; border: 1px solid var(--geolibre-border, #d1d5db); font-size: 11px; cursor: pointer; transition: background 0.15s; ${
        mode === "point"
          ? "background: var(--geolibre-primary); color: hsl(var(--primary-foreground)); border-color: var(--geolibre-primary);"
          : "background: transparent; color: inherit;"
      }`;
      btn.onclick = (e) => {
        e.stopPropagation();
        if (savingAsync) return;
        placementMode = mode;
        for (const child of modeRow.children) {
          const el = child as HTMLButtonElement;
          if (el.dataset.mode === mode) {
            el.style.background = "var(--geolibre-primary)";
            el.style.color = "hsl(var(--primary-foreground))";
            el.style.borderColor = "var(--geolibre-primary)";
          } else {
            el.style.background = "transparent";
            el.style.color = "inherit";
            el.style.borderColor = "var(--geolibre-border)";
          }
        }
        if (sizeControl) {
          sizeControl.row.style.display = mode === "point" ? "flex" : "none";
        }
      };
      return btn;
    };
    modeRow.appendChild(makeToggle(labels.atPoint, "point"));
    modeRow.appendChild(makeToggle(labels.pinnedToExtent, "extent"));
    container.appendChild(modeRow);

    imageWidget = createImageUploadWidget({
      labelText: labels.imageUrlPrompt,
      maxSide: PLACED_IMAGE_MAX_SIDE,
      allowUrlInput: true,
      urlPlaceholder: "https://example.com/image.png",
      allowRemove: true,
      onPendingChange: syncSaveDisabled,
      onChange: (_nextUrl, fileName) => {
        if (fileName && !titleEditedByUser && titleInput.value === defaultTitle) {
          const stem = titleFromImageFileName(fileName);
          if (stem) titleInput.value = stem;
        }
      },
    });
    container.appendChild(imageWidget.root);

    const attachedLabelTitle = document.createElement("label");
    attachedLabelTitle.style.cssText =
      "display: block; font-size: 11px; font-weight: 500; margin-bottom: 3px; color: var(--geolibre-fg-muted, #6b7280);";
    attachedLabelTitle.textContent = labels.attachedLabelPrompt || "Label";
    container.appendChild(attachedLabelTitle);

    labelInput = document.createElement("input");
    labelInput.type = "text";
    labelInput.className = "geolibre-annotation-label-input";
    labelInput.placeholder = labels.attachedLabelPlaceholder || "Optional label on map…";
    labelInput.style.cssText =
      "width: 100%; box-sizing: border-box; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--geolibre-border, #d1d5db); background: var(--geolibre-bg-subtle, #f9fafb); color: inherit; font-size: 12px; margin-bottom: 8px;";
    container.appendChild(labelInput);

    sizeControl = createSizeSliderRow(
      labels.iconSize || "Size",
      DEFAULT_PLACED_IMAGE_SIZE,
      MIN_PLACED_IMAGE_SIZE,
      MAX_PLACED_IMAGE_SIZE,
      4,
      " px",
      () => {},
    );
    container.appendChild(sizeControl.row);
  } else {
    const contentLabel = document.createElement("label");
    contentLabel.style.cssText =
      "display: block; font-size: 11px; font-weight: 500; margin-bottom: 3px; color: var(--geolibre-fg-muted, #6b7280);";
    contentLabel.textContent = type === "pin" ? labels.pinDescPrompt : labels.stickyNotePrompt;
    container.appendChild(contentLabel);

    descInput = document.createElement("textarea");
    descInput.rows = type === "pin" ? 2 : 3;
    descInput.placeholder =
      type === "pin" ? labels.pinDescPlaceholder : labels.stickyNotePlaceholder;
    descInput.style.cssText =
      "width: 100%; box-sizing: border-box; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--geolibre-border, #d1d5db); background: var(--geolibre-bg-subtle, #f9fafb); color: inherit; font-size: 12px; resize: vertical; margin-bottom: 8px;";
    container.appendChild(descInput);

    if (type === "pin") {
      sizeControl = createSizeSliderRow(
        labels.iconSize || "Size",
        DEFAULT_PIN_ICON_SIZE,
        MIN_PIN_ICON_SIZE,
        MAX_PIN_ICON_SIZE,
        2,
        " px",
        () => {},
      );
      sizeControl.row.style.display = "none";

      imageWidget = createImageUploadWidget({
        labelText: labels.customIconPrompt || "Custom icon (optional)",
        maxSide: PIN_ICON_MAX_SIDE,
        allowUrlInput: false,
        allowRemove: true,
        onPendingChange: syncSaveDisabled,
        onChange: (nextUrl) => {
          const hasIcon = Boolean(nextUrl);
          if (sizeControl) sizeControl.row.style.display = hasIcon ? "flex" : "none";
          colorRow.style.display = hasIcon ? "none" : "flex";
        },
      });
      container.appendChild(imageWidget.root);
      container.appendChild(sizeControl.row);
    }

    container.appendChild(colorRow);
  }

  const footer = document.createElement("div");
  footer.style.cssText = "display: flex; align-items: center; justify-content: flex-end; gap: 6px;";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.textContent = labels.cancel;
  cancelBtn.style.cssText =
    "padding: 5px 10px; border-radius: 6px; border: 1px solid var(--geolibre-border, #d1d5db); background: transparent; color: inherit; font-size: 12px; cursor: pointer;";
  cancelBtn.onclick = (e) => {
    e.stopPropagation();
    closeElementDialog();
  };
  footer.appendChild(cancelBtn);

  saveBtn.onclick = (e) => {
    e.stopPropagation();
    if (savingAsync || imageWidget?.isPending()) return;
    const enteredTitle = titleInput.value.trim();
    const title =
      type === "pin"
        ? enteredTitle
        : enteredTitle || (type === "sticky_note" ? "Sticky Note" : "Placed Image");
    const description = descInput ? descInput.value.trim() : "";

    if (type === "placed_image") {
      const resolvedImage = normalizeAnnotationImageUrl(imageWidget?.getValue() ?? "");
      if (!resolvedImage) {
        imageWidget?.setError(labels.imageUploadError || "Unsupported or invalid image file.");
        imageWidget?.focusInput();
        return;
      }
      const submittedMode = placementMode;
      const capturedLayerId = findAnnotationLayer(useAppStore.getState().layers)?.id ?? null;
      const attachedLabel = labelInput ? labelInput.value.trim() : "";
      if (submittedMode === "extent" && isSvgDataUrl(resolvedImage)) {
        savingAsync = true;
        syncSaveDisabled();
        imageWidget?.setError(null);
        void rasterizeSvgDataUrl(resolvedImage, PLACED_IMAGE_MAX_SIDE)
          .then((rasterUrl) => {
            savingAsync = false;
            syncSaveDisabled();
            if (activeElementDialog !== container || !pluginActive) return;
            if (
              capturedLayerId &&
              !useAppStore
                .getState()
                .layers.some((l) => l.id === capturedLayerId && isAnnotationLayer(l))
            ) {
              closeElementDialog();
              return;
            }
            onSubmit({
              title,
              description: "",
              label: attachedLabel,
              imageUrl: resolvedImage,
              overlayImageUrl: rasterUrl,
              targetAnnotationLayerId: capturedLayerId,
              placementMode: submittedMode,
            });
            closeElementDialog();
          })
          .catch(() => {
            savingAsync = false;
            syncSaveDisabled();
            if (activeElementDialog !== container) return;
            imageWidget?.setError(labels.imageUploadError || "Unsupported or invalid image file.");
          });
        return;
      }
      onSubmit({
        title,
        description: "",
        label: attachedLabel,
        imageUrl: resolvedImage,
        overlayImageUrl: resolvedImage,
        targetAnnotationLayerId: capturedLayerId,
        iconSize: submittedMode === "point" ? sizeControl?.getValue() : undefined,
        placementMode: submittedMode,
      });
      closeElementDialog();
      return;
    }

    const customIconUrl =
      type === "pin"
        ? (normalizeAnnotationImageUrl(imageWidget?.getValue()) ?? undefined)
        : undefined;
    onSubmit({
      title,
      description,
      iconUrl: customIconUrl,
      iconSize: customIconUrl ? sizeControl?.getValue() : undefined,
      color: selectedColor,
      placementMode,
    });
    closeElementDialog();
  };
  footer.appendChild(saveBtn);
  container.appendChild(footer);

  container.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      closeElementDialog();
    }
  };

  map.getCanvasContainer().appendChild(container);
  activeElementDialog = container;
  titleInput.focus();
  titleInput.select();
}

function handleClick(event: maplibregl.MapMouseEvent): void {
  if (!pluginActive) return;
  if (movingAnnotationId) {
    moveElementTo(movingAnnotationId, event.lngLat);
    movingAnnotationId = null;
    if (boundMap) boundMap.getCanvas().style.cursor = activeTool ? "crosshair" : "";
    return;
  }
  if (activeTool === "text") {
    openTextInput(event);
    return;
  }
  if (activeTool === "pin") {
    openElementDialog(event, "pin", (data) => {
      appendAnnotationFeatures([
        pinFeature(event.lngLat, data.title, data.description, data.color, {
          iconUrl: data.iconUrl,
          iconSize: data.iconSize,
        }),
      ]);
    });
    return;
  }
  if (activeTool === "sticky_note") {
    openElementDialog(event, "sticky_note", (data) => {
      appendAnnotationFeatures([
        stickyNoteFeature(event.lngLat, data.description || "Note", data.title, data.color),
      ]);
    });
    return;
  }
  if (activeTool === "placed_image") {
    openElementDialog(event, "placed_image", (data) => {
      const imageUrl = data.imageUrl || "";
      if (data.placementMode === "extent") {
        const overlayUrl = data.overlayImageUrl || imageUrl;
        const targetLayerId = data.targetAnnotationLayerId ?? null;
        // Corner-pinned placement: use the store's addImageOverlayLayer API.
        // Compute a rectangular extent around the click point, then let the
        // image overlay layer handle rendering. Also create a tracking feature
        // in the annotation layer so the Elements panel can list/manage it.
        const lng = event.lngLat.lng;
        const lat = event.lngLat.lat;
        // Default extent: ~0.01 deg each side (~1 km at equator).
        const d = 0.01;
        const corners: [number, number][] = [
          [lng - d, lat + d], // top-left
          [lng + d, lat + d], // top-right
          [lng + d, lat - d], // bottom-right
          [lng - d, lat - d], // bottom-left
        ];
        const overlayLayerId = useAppStore
          .getState()
          .addImageOverlayLayer(
            data.title,
            { url: overlayUrl, coordinates: corners },
            { bounds: [lng - d, lat - d, lng + d, lat + d] },
          );
        // Tracking feature so the Elements panel can manage this overlay.
        const trackingFeature: Feature = {
          type: "Feature",
          geometry: { type: "Point", coordinates: toPos(event.lngLat) },
          properties: {
            annotationId: nextAnnotationId(),
            __annotation: "placed_image",
            title: data.title,
            label: data.label ?? "",
            imageUrl,
            placementMode: "extent",
            overlayLayerId,
            overlayScale: 100,
            shape: TEXT_MARKER_SHAPE,
            text: "",
            visible: true,
          },
        };
        // Adding the linked overlay selects that non-annotation layer. Restore
        // the user's annotation target before routing the tracking feature.
        if (targetLayerId) {
          useAppStore.getState().selectLayer(targetLayerId);
        }
        appendAnnotationFeatures([trackingFeature], targetLayerId);
      } else {
        appendAnnotationFeatures([
          placedImageFeature(event.lngLat, imageUrl, data.title, {
            label: data.label ?? "",
            iconSize: data.iconSize,
          }),
        ]);
      }
    });
    return;
  }
  if (activeTool === "arrow") {
    handleArrowClick(event);
    return;
  }
}

function handleArrowClick(event: maplibregl.MapMouseEvent): void {
  const map = boundMap;
  if (!map) return;
  if (!arrowStart) {
    arrowStart = event.lngLat;
    return;
  }
  const features = buildArrow(map, arrowStart, event.lngLat);
  arrowStart = null;
  clearPreview(map);
  if (features.length) appendAnnotationFeatures(features);
}

function handleMouseDown(event: maplibregl.MapMouseEvent): void {
  if (!pluginActive) return;
  if (activeTool !== "rectangle" && activeTool !== "ellipse" && activeTool !== "freehand") {
    return;
  }
  // Only a primary (left) press starts a shape; mousedown fires for every
  // button, so a right-click would otherwise begin an accidental drag.
  if (event.originalEvent.button !== 0) return;
  // Map drag-to-pan is already disabled by setActiveTool() for these tools, so
  // nothing else is needed to keep the gesture from panning the map.
  isDragging = true;
  dragStart = event.lngLat;
  freehandPath = [[event.lngLat.lng, event.lngLat.lat]];
}

function handleMouseMove(event: maplibregl.MapMouseEvent): void {
  if (!pluginActive) return;
  const map = boundMap;
  if (!map) return;

  if (activeTool === "arrow" && arrowStart) {
    // Preview the shaft and a provisional arrowhead so the head's size and
    // direction are visible before the second click commits the arrow.
    setPreview(map, {
      type: "FeatureCollection",
      features: arrowFeatures(map, arrowStart, event.lngLat),
    });
    return;
  }

  if (!isDragging || !dragStart) return;

  if (activeTool === "rectangle") {
    setPreview(map, polygonPreview(rectangleRing(dragStart, event.lngLat)));
  } else if (activeTool === "ellipse") {
    setPreview(map, polygonPreview(ellipseRing(dragStart, event.lngLat)));
  } else if (activeTool === "freehand") {
    // Sample sparsely: only keep a point once the cursor has moved a few pixels
    // from the last, so a long stroke does not accumulate thousands of vertices.
    if (movedEnoughForFreehand(map, event.lngLat)) {
      freehandPath.push([event.lngLat.lng, event.lngLat.lat]);
    }
    // A LineString needs at least two positions; the path holds only the seed
    // point until the cursor first moves past the sampling threshold.
    if (freehandPath.length >= 2) {
      setPreview(map, {
        type: "FeatureCollection",
        features: [lineFeature(freehandPath)],
      });
    }
  }
}

const FREEHAND_MIN_PIXELS = 4;

/** True when the cursor has moved at least the sampling threshold from the last point. */
function movedEnoughForFreehand(map: maplibregl.Map, lngLat: maplibregl.LngLat): boolean {
  const last = freehandPath[freehandPath.length - 1];
  if (!last) return true;
  const a = map.project(lngLat);
  const b = map.project({ lng: last[0], lat: last[1] });
  if (!isValidProjectedPoint(a) || !isValidProjectedPoint(b)) return false;
  return Math.hypot(a.x - b.x, a.y - b.y) >= FREEHAND_MIN_PIXELS;
}

function handleMouseUp(event: maplibregl.MapMouseEvent): void {
  if (!pluginActive || !isDragging) return;
  const map = boundMap;
  isDragging = false;
  if (!map || !dragStart) {
    resetDrawState();
    return;
  }

  if (activeTool === "freehand") {
    // Freehand is an open line (a pen stroke), not a closed/filled shape.
    freehandPath.push([event.lngLat.lng, event.lngLat.lat]);
    const path = freehandPath;
    dragStart = null;
    freehandPath = [];
    clearPreview(map);
    // Require a real stroke: a tap (or a drag smaller than the sampling
    // threshold) yields just the seeded start and the release point, which would
    // commit a zero-length line. A genuine drag samples at least one mid-point.
    if (path.length >= 3) appendAnnotationFeatures([lineFeature(path)]);
    return;
  }

  let ring: Position[] | null = null;
  if (activeTool === "rectangle") {
    ring = rectangleRing(dragStart, event.lngLat);
  } else if (activeTool === "ellipse") {
    ring = ellipseRing(dragStart, event.lngLat);
  }

  dragStart = null;
  freehandPath = [];
  clearPreview(map);

  if (ring && ring.length >= 4 && !degenerateRing(ring)) {
    appendAnnotationFeatures([polygonFeature(ring)]);
  }
}

// ---------------------------------------------------------------------------
// Text input overlay
// ---------------------------------------------------------------------------

function openTextInput(event: maplibregl.MapMouseEvent): void {
  const map = boundMap;
  if (!map) return;
  cancelTextInput();

  const lngLat = event.lngLat;
  const input = document.createElement("input");
  input.type = "text";
  input.className = "geolibre-annotation-text-input";
  input.placeholder = labels.textPlaceholder;
  input.style.position = "absolute";
  input.style.left = `${event.point.x}px`;
  input.style.top = `${event.point.y}px`;
  input.style.zIndex = "5";

  // Enter/blur commit and Escape discards; each removes the input, which fires
  // `blur` again, so route everything through one idempotent finisher that adds
  // the feature (or not) and removes the node exactly once. Committing on blur
  // (rather than discarding) is deliberate: a click elsewhere on the map places
  // the typed label instead of silently losing it; an empty input adds nothing.
  let done = false;
  const onBlur = () => finish(true);
  const finish = (save: boolean) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    input.removeEventListener("blur", onBlur);
    input.remove();
    if (activeTextInput === input) {
      activeTextInput = null;
      finishTextInput = null;
    }
    if (save && value) appendAnnotationFeatures([textFeature(lngLat, value)]);
  };

  input.addEventListener("keydown", (keyEvent) => {
    keyEvent.stopPropagation();
    if (keyEvent.key === "Enter") {
      keyEvent.preventDefault();
      finish(true);
    } else if (keyEvent.key === "Escape") {
      keyEvent.preventDefault();
      finish(false);
    }
  });
  input.addEventListener("blur", onBlur);

  map.getCanvasContainer().appendChild(input);
  activeTextInput = input;
  finishTextInput = finish;
  // Focus after the click settles so the input keeps focus.
  window.setTimeout(() => input.focus(), 0);
}

function cancelTextInput(): void {
  finishTextInput?.(false);
}

// ---------------------------------------------------------------------------
// Feature builders
// ---------------------------------------------------------------------------

function toPos(lngLat: maplibregl.LngLat): Position {
  return [lngLat.lng, lngLat.lat];
}

function strokeProps(): Record<string, unknown> {
  return {
    stroke: strokeColor,
    "stroke-width": strokeWidth,
    "stroke-opacity": 1,
  };
}

function fillProps(): Record<string, unknown> {
  return {
    ...strokeProps(),
    fill: strokeColor,
    "fill-opacity": FILL_OPACITY,
  };
}

export function pinFeature(
  lngLat: maplibregl.LngLat,
  title: string,
  description: string = "",
  color: string = strokeColor,
  options?: { iconUrl?: string; iconSize?: number },
): Feature {
  const iconUrl =
    typeof options?.iconUrl === "string"
      ? (normalizeAnnotationImageUrl(options.iconUrl) ?? undefined)
      : undefined;
  const iconSize =
    typeof options?.iconSize === "number" && Number.isFinite(options.iconSize)
      ? clampAnnotationIconSize(
          options.iconSize,
          DEFAULT_PIN_ICON_SIZE,
          MIN_PIN_ICON_SIZE,
          MAX_PIN_ICON_SIZE,
        )
      : undefined;
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: toPos(lngLat) },
    properties: {
      annotationId: nextAnnotationId(),
      __annotation: "pin",
      title,
      description,
      pinColor: color,
      ...(iconUrl ? { iconUrl } : {}),
      ...(iconSize !== undefined ? { iconSize } : {}),
      // Keep TEXT_MARKER_SHAPE to exclude from the circle layer; set text to
      // empty so the text symbol layer renders nothing — the custom HTML marker
      // (syncPinMarkers) handles all visual rendering.
      shape: TEXT_MARKER_SHAPE,
      text: "",
      visible: true,
    },
  };
}

export function stickyNoteFeature(
  lngLat: maplibregl.LngLat,
  text: string,
  title: string = "Sticky Note",
  color: string = strokeColor,
): Feature {
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: toPos(lngLat) },
    properties: {
      annotationId: nextAnnotationId(),
      __annotation: "sticky_note",
      title,
      description: text,
      // Keep TEXT_MARKER_SHAPE to exclude from the circle layer; set text to
      // empty so the text symbol layer renders nothing — the custom HTML marker
      // (syncStickyNoteMarkers) handles all visual rendering as a card.
      shape: TEXT_MARKER_SHAPE,
      text: "",
      fill: color,
      visible: true,
    },
  };
}

export function placedImageFeature(
  lngLat: maplibregl.LngLat,
  imageUrl: string,
  title: string = "Placed Image",
  options?: { label?: string; description?: string; iconSize?: number },
): Feature {
  const normalizedUrl = normalizeAnnotationImageUrl(imageUrl) ?? "";
  const iconSize =
    typeof options?.iconSize === "number" && Number.isFinite(options.iconSize)
      ? clampAnnotationIconSize(
          options.iconSize,
          DEFAULT_PLACED_IMAGE_SIZE,
          MIN_PLACED_IMAGE_SIZE,
          MAX_PLACED_IMAGE_SIZE,
        )
      : undefined;
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: toPos(lngLat) },
    properties: {
      annotationId: nextAnnotationId(),
      __annotation: "placed_image",
      title,
      imageUrl: normalizedUrl,
      ...(options?.label !== undefined ? { label: options.label } : {}),
      ...(options?.description ? { description: options.description } : {}),
      ...(iconSize !== undefined ? { iconSize } : {}),
      // Keep TEXT_MARKER_SHAPE to exclude from the circle layer; set text to
      // empty — the HTML marker (syncPlacedImageMarkers) handles display.
      shape: TEXT_MARKER_SHAPE,
      text: "",
      visible: true,
    },
  };
}

function lineFeature(coordinates: Position[]): Feature {
  return {
    type: "Feature",
    geometry: { type: "LineString", coordinates },
    properties: {
      annotationId: nextAnnotationId(),
      __annotation: "freehand",
      title: "Freehand stroke",
      visible: true,
      ...strokeProps(),
    },
  };
}

function polygonFeature(ring: Position[]): Feature {
  return {
    type: "Feature",
    geometry: { type: "Polygon", coordinates: [ensureCcwRing(ring)] },
    properties: {
      annotationId: nextAnnotationId(),
      __annotation: "highlight",
      title: "Highlight shape",
      visible: true,
      ...fillProps(),
    },
  };
}

function textFeature(lngLat: maplibregl.LngLat, text: string): Feature {
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: toPos(lngLat) },
    properties: {
      annotationId: nextAnnotationId(),
      __annotation: "text",
      title: text,
      shape: TEXT_MARKER_SHAPE,
      text,
      "text-color": strokeColor,
      visible: true,
    },
  };
}

type GlobePickableMap = maplibregl.Map & {
  pickLngLat?: (point: { x: number; y: number }) => [number, number] | null;
};

function unprojectChecked(map: maplibregl.Map, x: number, y: number): Position | null {
  const pickLngLat = (map as GlobePickableMap).pickLngLat;
  if (typeof pickLngLat === "function") {
    const picked = pickLngLat.call(map, { x, y });
    return picked && Number.isFinite(picked[0]) && Number.isFinite(picked[1]) ? picked : null;
  }
  const pos = toPos(map.unproject([x, y]));
  return Number.isFinite(pos[0]) && Number.isFinite(pos[1]) ? pos : null;
}

/**
 * Build the two features of an arrow: the shaft (a line) and a filled triangle
 * arrowhead at the end. The head is sized in screen pixels at the current zoom
 * and filled with the shaft color so the two read as one arrow. Returns an empty
 * array for a zero-length arrow. Used for both the live preview and the
 * committed arrow; the caller stamps a shared `annotationId` (see buildArrow).
 */
export function arrowFeatures(
  map: maplibregl.Map,
  start: maplibregl.LngLat,
  end: maplibregl.LngLat,
): Feature[] {
  const startPx = map.project(start);
  const endPx = map.project(end);
  if (!isValidProjectedPoint(startPx) || !isValidProjectedPoint(endPx)) return [];
  const dx = endPx.x - startPx.x;
  const dy = endPx.y - startPx.y;
  const length = Math.hypot(dx, dy);
  if (!Number.isFinite(length) || length < 2) return [];

  const shaft = lineFeature([toPos(start), toPos(end)]);

  const ux = dx / length;
  const uy = dy / length;
  // Perpendicular unit vector.
  const px = -uy;
  const py = ux;
  // Shrink the head for a short shaft so its base never sits behind the start
  // point (which would draw an inverted arrowhead the shaft punches through).
  const headLength = Math.min(ARROWHEAD_LENGTH_PX, length * 0.6);
  const headHalfWidth = ARROWHEAD_HALF_WIDTH_PX * (headLength / ARROWHEAD_LENGTH_PX);
  const baseX = endPx.x - ux * headLength;
  const baseY = endPx.y - uy * headLength;

  const tip = toPos(end);
  const left = unprojectChecked(map, baseX + px * headHalfWidth, baseY + py * headHalfWidth);
  const right = unprojectChecked(map, baseX - px * headHalfWidth, baseY - py * headHalfWidth);
  if (!left || !right) {
    return [shaft];
  }
  const head: Feature = {
    type: "Feature",
    geometry: {
      type: "Polygon",
      coordinates: [ensureCcwRing([tip, left, right, tip])],
    },
    properties: {
      __annotation: "arrowhead",
      fill: strokeColor,
      "fill-opacity": 1,
      stroke: strokeColor,
      "stroke-width": 1,
    },
  };

  return [shaft, head];
}

/** An arrow's features with a shared `annotationId` so its parts delete together. */
function buildArrow(
  map: maplibregl.Map,
  start: maplibregl.LngLat,
  end: maplibregl.LngLat,
): Feature[] {
  const features = arrowFeatures(map, start, end);
  if (!features.length) return features;
  const annotationId = nextAnnotationId();
  for (const feature of features) {
    (feature.properties as Record<string, unknown>).annotationId = annotationId;
  }
  return features;
}

// A per-load random prefix so ids minted this session cannot collide with ids
// already saved in a reopened project (the counter restarts at 0 each load, so
// a bare `annotation-N` would clash and make "Delete last" drop a saved arrow).
const ANNOTATION_ID_PREFIX = Math.random().toString(36).slice(2, 8);
let annotationCounter = 0;
/**
 * A session-unique id grouping the parts of one annotation (e.g. an arrow's
 * shaft and head). Uniqueness is what lets "Delete last" remove every part of a
 * grouped annotation by id regardless of their order in the feature array; the
 * per-load prefix plus monotonic counter guarantees it within and across loads.
 */
function nextAnnotationId(): string {
  annotationCounter += 1;
  return `annotation-${ANNOTATION_ID_PREFIX}-${annotationCounter}`;
}

function rectangleRing(a: maplibregl.LngLat, b: maplibregl.LngLat): Position[] {
  return [
    [a.lng, a.lat],
    [b.lng, a.lat],
    [b.lng, b.lat],
    [a.lng, b.lat],
    [a.lng, a.lat],
  ];
}

function ellipseRing(a: maplibregl.LngLat, b: maplibregl.LngLat): Position[] {
  const cx = (a.lng + b.lng) / 2;
  const cy = (a.lat + b.lat) / 2;
  const rx = Math.abs(b.lng - a.lng) / 2;
  const ry = Math.abs(b.lat - a.lat) / 2;
  const ring: Position[] = [];
  for (let i = 0; i <= ELLIPSE_SEGMENTS; i += 1) {
    const angle = (i / ELLIPSE_SEGMENTS) * Math.PI * 2;
    ring.push([cx + rx * Math.cos(angle), cy + ry * Math.sin(angle)]);
  }
  return ring;
}

/**
 * A drag that is flat in either dimension produces an invisible zero-area
 * polygon (e.g. a purely horizontal rectangle drag), so reject a ring whose
 * bounding box collapses in width OR height, not only when both collapse.
 */
function degenerateRing(ring: Position[]): boolean {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of ring) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return maxX - minX < 1e-9 || maxY - minY < 1e-9;
}

/**
 * Normalize a closed ring to counterclockwise winding (RFC 7946 §3.1.6 for a
 * polygon exterior ring), so annotations round-trip through strict GeoJSON
 * validators and winding-sensitive tools (e.g. Turf) regardless of the
 * direction the user dragged or aimed an arrow.
 */
function ensureCcwRing(ring: Position[]): Position[] {
  let twiceArea = 0;
  for (let i = 0; i < ring.length - 1; i += 1) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[i + 1];
    twiceArea += x1 * y2 - x2 * y1;
  }
  return twiceArea < 0 ? [...ring].reverse() : ring;
}

// ---------------------------------------------------------------------------
// Preview rendering (transient, not persisted)
// ---------------------------------------------------------------------------

function polygonPreview(ring: Position[]): FeatureCollection {
  return { type: "FeatureCollection", features: [polygonFeature(ring)] };
}

function setPreview(map: maplibregl.Map, data: FeatureCollection): void {
  const existing = map.getSource(PREVIEW_SOURCE_ID) as maplibregl.GeoJSONSource | undefined;
  if (existing) {
    // The preview paint is data-driven (below), so the regenerated features —
    // which carry the current color/width — update the appearance on their own;
    // no per-property repaint is needed when color/width changes mid-draw.
    updateGeoJsonSourceData(existing, data);
    return;
  }
  map.addSource(PREVIEW_SOURCE_ID, { type: "geojson", data });
  // Read the same per-feature simplestyle the committed features carry, so the
  // preview matches the result — in particular the arrowhead previews as a solid
  // fill with a thin outline rather than the faint, thickly-outlined polygon a
  // flat preview style produced.
  map.addLayer({
    id: PREVIEW_FILL_LAYER_ID,
    type: "fill",
    source: PREVIEW_SOURCE_ID,
    filter: ["==", ["geometry-type"], "Polygon"],
    paint: {
      "fill-color": ["coalesce", ["get", "fill"], strokeColor],
      "fill-opacity": ["coalesce", ["get", "fill-opacity"], FILL_OPACITY],
    },
  });
  map.addLayer({
    id: PREVIEW_LINE_LAYER_ID,
    type: "line",
    source: PREVIEW_SOURCE_ID,
    // No dash: a dashed pattern was also drawn over the arrowhead polygon's
    // outline, so the previewed head looked unlike the (solid) committed one.
    // A solid, per-feature stroke makes the preview match the result exactly.
    paint: {
      "line-color": ["coalesce", ["get", "stroke"], strokeColor],
      "line-width": ["coalesce", ["get", "stroke-width"], strokeWidth],
    },
  });
}

function clearPreview(map: maplibregl.Map): void {
  // Deactivation on a renderer swap runs after the old map is torn down, and a
  // removed mapbox-gl map throws from `getLayer` (its style is gone); there is
  // nothing left to clear from it either way.
  try {
    if (map.getLayer(PREVIEW_LINE_LAYER_ID)) map.removeLayer(PREVIEW_LINE_LAYER_ID);
    if (map.getLayer(PREVIEW_FILL_LAYER_ID)) map.removeLayer(PREVIEW_FILL_LAYER_ID);
    if (map.getSource(PREVIEW_SOURCE_ID)) map.removeSource(PREVIEW_SOURCE_ID);
  } catch {
    // Already torn down with the map.
  }
}

// ---------------------------------------------------------------------------
// Store integration
// ---------------------------------------------------------------------------

function isAnnotationLayer(layer: GeoLibreLayer): boolean {
  return layer.metadata.sourceKind === ANNOTATIONS_SOURCE_KIND;
}

function findAnnotationLayer(layers: GeoLibreLayer[]): GeoLibreLayer | undefined {
  const selectedId = useAppStore.getState().selectedLayerId;
  const selected = layers.find((layer) => layer.id === selectedId);
  if (selected && isAnnotationLayer(selected)) {
    annotationLayerId = selected.id;
    return selected;
  }
  if (annotationLayerId) {
    const tracked = layers.find((layer) => layer.id === annotationLayerId);
    // Verify the tracked layer is still an annotation layer: after a project
    // reload `annotationLayerId` may be stale and (however unlikely) collide
    // with an unrelated layer's id until `rediscoverAnnotationLayer` runs.
    if (tracked && isAnnotationLayer(tracked)) return tracked;
  }
  return layers.find(isAnnotationLayer);
}

/** Locate an existing annotation layer (e.g. after reopening a project). */
function rediscoverAnnotationLayer(): void {
  const layer = findAnnotationLayer(useAppStore.getState().layers);
  annotationLayerId = layer?.id ?? null;
  if (layer) {
    ensureAnnotationIdBackfill(layer);
  }
}

function ensureAnnotationIdBackfill(annotationLayer?: GeoLibreLayer): void {
  const store = useAppStore.getState();
  // Without an explicit layer, backfill every annotation layer: markers render
  // across all of them, so legacy features in a non-selected layer would
  // otherwise never get an `annotationId` and would group under "undefined".
  const layers = annotationLayer ? [annotationLayer] : store.layers.filter(isAnnotationLayer);
  for (const layer of layers) backfillLayerAnnotationIds(store, layer);
}

function backfillLayerAnnotationIds(
  store: ReturnType<typeof useAppStore.getState>,
  layer: GeoLibreLayer,
): void {
  if (!layer.geojson || !Array.isArray(layer.geojson.features)) return;

  const rawFeatures = layer.geojson.features as Feature[];
  let changed = false;

  const updatedFeatures = rawFeatures.map((f) => {
    const props = (f.properties as Record<string, unknown>) ?? {};
    if (!props.annotationId) {
      changed = true;
      return {
        ...f,
        properties: {
          ...props,
          annotationId: crypto.randomUUID(),
        },
      };
    }
    return f;
  });

  if (changed) {
    store.updateLayer(layer.id, {
      geojson: {
        ...layer.geojson,
        type: "FeatureCollection",
        features: updatedFeatures,
      },
    });
  }
}

function appendAnnotationFeatures(features: Feature[], preferredLayerId?: string | null): void {
  if (!features.length) return;
  const store = useAppStore.getState();
  // Prefer an explicitly captured annotation layer (e.g. from an async extent
  // rasterization), then the selected layer when it is an annotation layer,
  // falling back to the tracked/first one so unrelated layer selections never
  // spawn extra "Annotations N" layers.
  const existing =
    (preferredLayerId
      ? store.layers.find((layer) => layer.id === preferredLayerId && isAnnotationLayer(layer))
      : undefined) ?? findAnnotationLayer(store.layers);

  if (existing) {
    annotationLayerId = existing.id;
    const next: FeatureCollection = {
      type: "FeatureCollection",
      features: [...(existing.geojson?.features ?? []), ...features],
    };
    store.updateLayer(existing.id, { geojson: next });
    return;
  }

  // Build the layer fully and add it in a single store mutation, so it never
  // appears with `sourceKind`/`simpleStyleEnabled` unset (which would briefly
  // render the first annotation without its per-feature colors). Text labels
  // carry their own `text-color`, shapes/arrows their own stroke/fill, so no
  // layer-level color needs setting here.
  createAnnotationLayer(features);
}

/** Create and select an annotation layer, including an intentionally empty one. */
function createAnnotationLayer(features: Feature[] = []): string {
  const store = useAppStore.getState();
  const id = crypto.randomUUID();
  const names = new Set(store.layers.filter(isAnnotationLayer).map((layer) => layer.name));
  let ordinal = 1;
  let name = labels.layerName;
  while (names.has(name)) {
    ordinal += 1;
    name = `${labels.layerName} ${ordinal}`;
  }
  const layer: GeoLibreLayer = {
    id,
    name,
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: {
      ...DEFAULT_LAYER_STYLE,
      // Force the simplestyle path on so per-feature stroke/fill always apply,
      // even when the first annotation is text (which carries no simplestyle).
      simpleStyleEnabled: true,
    },
    metadata: { sourceKind: ANNOTATIONS_SOURCE_KIND },
    geojson: { type: "FeatureCollection", features },
    sourcePath: `${ANNOTATIONS_SOURCE_PATH}/${id}`,
  };
  store.addLayer(layer);
  store.selectLayer(id);
  annotationLayerId = id;
  return id;
}

/** Remove the most recently added annotation (and its arrowhead, if any). */
function deleteLastAnnotation(): void {
  const store = useAppStore.getState();
  const layer = findAnnotationLayer(store.layers);
  const features = layer?.geojson?.features;
  if (!layer || !features || features.length === 0) return;

  const last = features[features.length - 1];
  const groupId = (last.properties as Record<string, unknown> | null)?.annotationId;
  let remaining: Feature[];
  if (typeof groupId === "string") {
    remaining = features.filter(
      (feature) => (feature.properties as Record<string, unknown> | null)?.annotationId !== groupId,
    );
  } else {
    remaining = features.slice(0, -1);
  }

  if (remaining.length === 0) {
    store.removeLayer(layer.id);
    annotationLayerId = null;
    return;
  }
  store.updateLayer(layer.id, {
    geojson: { type: "FeatureCollection", features: remaining },
  });
}

/** Remove the whole annotation layer. */
function clearAllAnnotations(): void {
  const store = useAppStore.getState();
  const layer = findAnnotationLayer(store.layers);
  if (!layer) return;
  store.removeLayer(layer.id);
  annotationLayerId = null;
}

// ---------------------------------------------------------------------------
// Elements Panel UI & Control
// ---------------------------------------------------------------------------

export function renderElementsPanel(container: HTMLElement): () => void {
  container.innerHTML = "";
  container.className = "geolibre-elements-panel";
  container.style.cssText =
    "padding: 12px; font-family: var(--font-sans); font-size: 13px; color: var(--geolibre-fg); height: 100%; box-sizing: border-box; overflow-y: auto; display: flex; flex-direction: column; gap: 8px;";

  interface ElementEditDraft {
    id: string;
    title: string;
    label: string;
    description: string;
    imageUrl: string;
    imageFileName: string;
    iconUrl: string;
    iconFileName: string;
    iconSize: number;
    iconSizeDirty: boolean;
    overlayScale: number;
    uploadPending: boolean;
    uploadGenerationRef: { current: number };
    errorMessage: string | null;
    savingAsync: boolean;
    color: string;
    width: string;
  }

  let editingId: string | null = null;
  let editDraft: ElementEditDraft | null = null;
  let editSessionId = 0;
  const clearEditing = () => {
    editSessionId += 1;
    editingId = null;
    editDraft = null;
  };
  const startEditing = (id: string) => {
    editSessionId += 1;
    editingId = id;
    editDraft = null;
  };

  const update = () => {
    const store = useAppStore.getState();
    const layer = findAnnotationLayer(store.layers);
    const rawFeatures = (layer?.geojson?.features as Feature[]) ?? [];

    const map = new Map<
      string,
      {
        id: string;
        type: string;
        title: string;
        description?: string;
        visible: boolean;
        features: Feature[];
      }
    >();

    for (const f of rawFeatures) {
      const props = (f.properties as Record<string, unknown>) ?? {};
      const id = String(props.annotationId);
      if (!map.has(id)) {
        const type = String(props.__annotation || props.shape || "element");
        const title = String(props.title || props.text || "Element");
        const description = props.description ? String(props.description) : undefined;
        const visible = props.visible !== false;
        map.set(id, { id, type, title, description, visible, features: [f] });
      } else {
        map.get(id)!.features.push(f);
      }
    }

    const elements = Array.from(map.values());
    container.innerHTML = "";

    const header = document.createElement("div");
    header.style.cssText =
      "display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--geolibre-border, #e5e7eb); padding-bottom: 6px; font-weight: 600;";
    header.textContent = `${labels.elementsPanelTitle} (${elements.length})`;
    container.appendChild(header);

    const layerRow = document.createElement("div");
    layerRow.style.cssText = "display:flex; gap:6px; align-items:center;";
    const layerPicker = document.createElement("div");
    layerPicker.style.cssText = "position:relative; flex:1; min-width:0;";
    const layerSelect = document.createElement("button");
    layerSelect.type = "button";
    layerSelect.setAttribute("aria-label", labels.layerName);
    layerSelect.setAttribute("aria-haspopup", "listbox");
    layerSelect.setAttribute("aria-expanded", "false");
    layerSelect.style.cssText =
      "width:100%; min-width:0; padding:5px 8px; display:flex; align-items:center; justify-content:space-between; gap:8px; border:1px solid var(--geolibre-border,#d1d5db); border-radius:5px; background:var(--geolibre-bg,#fff); color:inherit; cursor:pointer; text-align:left;";
    const selectedLayerName = document.createElement("span");
    selectedLayerName.style.cssText =
      "overflow:hidden; text-overflow:ellipsis; white-space:nowrap;";
    selectedLayerName.textContent = layer?.name ?? labels.layerName;
    const layerChevron = document.createElement("span");
    layerChevron.textContent = "⌄";
    layerChevron.setAttribute("aria-hidden", "true");
    layerSelect.append(selectedLayerName, layerChevron);
    const layerMenu = document.createElement("div");
    layerMenu.hidden = true;
    layerMenu.setAttribute("role", "listbox");
    layerMenu.style.cssText =
      "position:absolute; top:calc(100% + 4px); left:0; right:0; z-index:100; padding:4px; display:flex; flex-direction:column; gap:2px; border:1px solid var(--geolibre-border,#d1d5db); border-radius:5px; background:var(--geolibre-bg,#fff); color:inherit; box-shadow:0 6px 18px rgba(0,0,0,.2);";
    for (const candidate of store.layers.filter(isAnnotationLayer)) {
      const option = document.createElement("button");
      option.type = "button";
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(candidate.id === layer?.id));
      option.textContent = candidate.name;
      option.style.cssText =
        "width:100%; padding:6px 8px; border:0; border-radius:4px; background:transparent; color:inherit; cursor:pointer; text-align:left;";
      option.onclick = () => {
        annotationLayerId = candidate.id;
        store.selectLayer(candidate.id);
        update();
      };
      layerMenu.appendChild(option);
    }
    layerSelect.onclick = () => {
      layerMenu.hidden = !layerMenu.hidden;
      layerSelect.setAttribute("aria-expanded", String(!layerMenu.hidden));
    };
    layerPicker.addEventListener("focusout", (event) => {
      if (!layerPicker.contains((event as FocusEvent).relatedTarget as Node | null)) {
        layerMenu.hidden = true;
        layerSelect.setAttribute("aria-expanded", "false");
      }
    });
    layerPicker.append(layerSelect, layerMenu);
    layerRow.appendChild(layerPicker);
    const addLayer = document.createElement("button");
    addLayer.type = "button";
    addLayer.textContent = "+";
    addLayer.title = labels.newLayer;
    addLayer.setAttribute("aria-label", labels.newLayer);
    addLayer.style.cssText =
      "width:30px; height:30px; flex:0 0 30px; display:inline-flex; align-items:center; justify-content:center; border:1px solid var(--geolibre-border,#d1d5db); border-radius:5px; background:var(--geolibre-bg-subtle,#f3f4f6); color:inherit; font-size:20px; font-weight:500; line-height:1; cursor:pointer;";
    addLayer.onclick = () => {
      createAnnotationLayer();
      update();
    };
    layerRow.appendChild(addLayer);
    container.appendChild(layerRow);

    if (elements.length === 0) {
      const empty = document.createElement("div");
      empty.style.cssText = "color: var(--geolibre-fg-muted); text-align: center; padding: 24px 0;";
      empty.textContent = labels.noElements;
      container.appendChild(empty);
      return;
    }

    const list = document.createElement("div");
    list.style.cssText = "display: flex; flex-direction: column; gap: 6px;";

    elements.forEach((el, index) => {
      const isEditing = editingId === el.id;
      const row = document.createElement("div");
      row.style.cssText = `display: flex; ${
        isEditing ? "flex-direction: column; align-items: stretch;" : "align-items: center;"
      } gap: 6px; padding: 6px 8px; border-radius: 6px; background: var(--geolibre-bg-subtle, #f9fafb); border: 1px solid var(--geolibre-border, #e5e7eb); ${
        !el.visible ? "opacity: 0.5;" : ""
      }`;

      const firstRowProps = (el.features[0]?.properties as Record<string, unknown>) ?? {};
      const rowThumbRaw =
        el.type === "placed_image"
          ? firstRowProps.imageUrl
          : el.type === "pin"
            ? firstRowProps.iconUrl
            : undefined;
      const rowThumbUrl = normalizeAnnotationImageUrl(rowThumbRaw) ?? "";

      const icon = document.createElement("span");
      icon.style.cssText =
        "display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; flex: 0 0 20px; color: var(--geolibre-fg-muted, #6b7280);";
      if (rowThumbUrl) {
        const thumbImg = document.createElement("img");
        thumbImg.className = "geolibre-element-thumb";
        thumbImg.src = rowThumbUrl;
        thumbImg.alt = "";
        thumbImg.style.cssText =
          "width: 20px; height: 20px; object-fit: contain; border-radius: 3px; display: block;";
        thumbImg.onerror = () => {
          icon.innerHTML = getGlyphIcon(el.type);
        };
        icon.appendChild(thumbImg);
      } else {
        icon.innerHTML = getGlyphIcon(el.type);
      }

      const titleContainer = document.createElement("div");
      titleContainer.style.cssText =
        "flex: 1; min-width: 0; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;";

      if (isEditing) {
        titleContainer.style.cssText = "width:100%; min-width:0; display:grid; gap:6px;";
        const firstProps = firstRowProps;
        const isPlacedImage = el.type === "placed_image";
        const isExtentImage = isPlacedImage && firstProps.placementMode === "extent";
        const isPin = el.type === "pin";

        const storedScale =
          typeof firstProps.overlayScale === "number" &&
          Number.isFinite(firstProps.overlayScale) &&
          firstProps.overlayScale > 0
            ? Math.min(400, Math.max(25, Math.round(firstProps.overlayScale)))
            : 100;

        const latestIconSize = isPin
          ? clampAnnotationIconSize(
              firstProps.iconSize,
              DEFAULT_PIN_ICON_SIZE,
              MIN_PIN_ICON_SIZE,
              MAX_PIN_ICON_SIZE,
            )
          : clampAnnotationIconSize(
              firstProps.iconSize,
              DEFAULT_PLACED_IMAGE_SIZE,
              MIN_PLACED_IMAGE_SIZE,
              MAX_PLACED_IMAGE_SIZE,
            );

        if (!editDraft || editDraft.id !== el.id) {
          const initialTitle =
            typeof firstProps.title === "string"
              ? firstProps.title
              : el.type === "pin"
                ? ""
                : el.title;
          editDraft = {
            id: el.id,
            title: initialTitle,
            label: typeof firstProps.label === "string" ? firstProps.label : el.title,
            description: el.description ?? "",
            imageUrl: typeof firstProps.imageUrl === "string" ? firstProps.imageUrl : "",
            imageFileName: "",
            iconUrl: typeof firstProps.iconUrl === "string" ? firstProps.iconUrl : "",
            iconFileName: "",
            iconSize: latestIconSize,
            iconSizeDirty: false,
            overlayScale: storedScale,
            uploadPending: false,
            uploadGenerationRef: { current: 0 },
            errorMessage: null,
            savingAsync: false,
            color: String(
              firstProps.pinColor ||
                firstProps["text-color"] ||
                firstProps.stroke ||
                firstProps.fill ||
                DEFAULT_COLOR,
            ),
            width: String(firstProps["stroke-width"] || DEFAULT_WIDTH),
          };
        } else if (!editDraft.iconSizeDirty) {
          editDraft.iconSize = latestIconSize;
        }
        const draft = editDraft;
        const activeSessionId = editSessionId;

        const input = document.createElement("input");
        input.type = "text";
        input.value = draft.title;
        input.placeholder = el.type === "pin" ? labels.pinTitlePrompt : labels.titlePrompt;
        input.addEventListener("input", () => {
          draft.title = input.value;
        });

        let attachedLabelInput: HTMLInputElement | null = null;
        if (isPlacedImage) {
          attachedLabelInput = document.createElement("input");
          attachedLabelInput.type = "text";
          attachedLabelInput.className = "geolibre-elements-label-input";
          attachedLabelInput.value = draft.label;
          attachedLabelInput.placeholder =
            labels.attachedLabelPlaceholder || "Optional label on map…";
          attachedLabelInput.addEventListener("input", () => {
            draft.label = attachedLabelInput!.value;
          });
        }

        const description = document.createElement("textarea");
        description.value = draft.description;
        description.placeholder = labels.pinDescPrompt;
        description.rows = 2;
        description.addEventListener("input", () => {
          draft.description = description.value;
        });
        const supportsColor = !isPlacedImage;
        const supportsWidth = ["highlight", "freehand", "line"].includes(el.type);
        const color = document.createElement("input");
        color.type = "color";
        color.value = draft.color;
        color.title = labels.color;
        color.addEventListener("input", () => {
          draft.color = color.value;
        });
        const width = document.createElement("input");
        width.type = "number";
        width.min = "1";
        width.max = "20";
        width.value = draft.width;
        width.title = labels.width;
        width.addEventListener("input", () => {
          draft.width = width.value;
        });
        const textFields: HTMLElement[] = [input, description, width];
        if (attachedLabelInput) textFields.push(attachedLabelInput);
        for (const field of textFields) {
          field.style.cssText =
            "width:100%; box-sizing:border-box; font-size:12px; padding:4px 6px; border:1px solid hsl(var(--border)); border-radius:4px; background:var(--geolibre-bg,#fff); color:var(--geolibre-fg,inherit);";
        }

        const save = document.createElement("button");
        save.type = "button";
        save.textContent = labels.saveElement;
        save.style.cssText =
          "border: none; background: none; cursor: pointer; color: hsl(var(--primary)); font-size: 12px; font-weight: 500; padding: 2px;";

        let editImageWidget: ImageUploadWidget | null = null;
        let editSizeControl: ReturnType<typeof createSizeSliderRow> | null = null;
        let extentScaleControl: ReturnType<typeof createSizeSliderRow> | null = null;
        const syncSaveState = () => {
          const busy =
            draft.savingAsync || draft.uploadPending || Boolean(editImageWidget?.isPending());
          save.disabled = busy;
          save.style.opacity = busy ? "0.5" : "";
          save.style.cursor = busy ? "not-allowed" : "pointer";
        };

        if (isPin) {
          editSizeControl = createSizeSliderRow(
            labels.iconSize || "Size",
            draft.iconSize,
            MIN_PIN_ICON_SIZE,
            MAX_PIN_ICON_SIZE,
            2,
            " px",
            (v) => {
              draft.iconSize = v;
              draft.iconSizeDirty = true;
            },
          );
          editSizeControl.row.style.marginBottom = "0";
          editSizeControl.row.style.display = draft.iconUrl ? "flex" : "none";
          color.style.display = draft.iconUrl ? "none" : "";

          editImageWidget = createImageUploadWidget({
            labelText: labels.customIconPrompt || "Custom icon (optional)",
            initialUrl: draft.iconUrl,
            initialFileName: draft.iconFileName || undefined,
            initialError: draft.errorMessage,
            initialPending: draft.uploadPending,
            generationRef: draft.uploadGenerationRef,
            maxSide: PIN_ICON_MAX_SIDE,
            allowUrlInput: false,
            allowRemove: true,
            onErrorChange: (message) => {
              if (activeSessionId !== editSessionId) return;
              draft.errorMessage = message;
            },
            onPendingChange: (isPending) => {
              if (activeSessionId !== editSessionId) return;
              draft.uploadPending = isPending;
              syncSaveState();
              if (!isPending && editImageWidget && !editImageWidget.root.isConnected) {
                update();
              }
            },
            onChange: (nextUrl, fileName) => {
              if (activeSessionId !== editSessionId) return;
              draft.iconUrl = nextUrl;
              draft.iconFileName = fileName ?? "";
              const hasIcon = Boolean(nextUrl);
              if (editSizeControl) editSizeControl.row.style.display = hasIcon ? "flex" : "none";
              color.style.display = hasIcon ? "none" : "";
              if (editImageWidget && !editImageWidget.root.isConnected) {
                update();
              }
            },
          });
          editImageWidget.root.style.marginBottom = "0";
        } else if (isPlacedImage) {
          editImageWidget = createImageUploadWidget({
            labelText: labels.imageUrlPrompt,
            initialUrl: draft.imageUrl,
            initialFileName: draft.imageFileName || undefined,
            initialError: draft.errorMessage,
            initialPending: draft.uploadPending,
            generationRef: draft.uploadGenerationRef,
            maxSide: PLACED_IMAGE_MAX_SIDE,
            allowUrlInput: true,
            urlPlaceholder: "https://example.com/image.png",
            allowRemove: true,
            onErrorChange: (message) => {
              if (activeSessionId !== editSessionId) return;
              draft.errorMessage = message;
            },
            onPendingChange: (isPending) => {
              if (activeSessionId !== editSessionId) return;
              draft.uploadPending = isPending;
              syncSaveState();
              if (!isPending && editImageWidget && !editImageWidget.root.isConnected) {
                update();
              }
            },
            onChange: (nextUrl, fileName) => {
              if (activeSessionId !== editSessionId) return;
              draft.imageUrl = nextUrl;
              draft.imageFileName = fileName ?? "";
              if (editImageWidget && !editImageWidget.root.isConnected) {
                update();
              }
            },
          });
          editImageWidget.root.style.marginBottom = "0";

          if (isExtentImage) {
            extentScaleControl = createSizeSliderRow(
              labels.extentScale || "Scale",
              draft.overlayScale,
              25,
              400,
              5,
              "%",
              (v) => {
                draft.overlayScale = v;
              },
            );
            extentScaleControl.row.style.marginBottom = "0";
          } else {
            editSizeControl = createSizeSliderRow(
              labels.iconSize || "Size",
              draft.iconSize,
              MIN_PLACED_IMAGE_SIZE,
              MAX_PLACED_IMAGE_SIZE,
              4,
              " px",
              (v) => {
                draft.iconSize = v;
                draft.iconSizeDirty = true;
              },
            );
            editSizeControl.row.style.marginBottom = "0";
          }
        }
        syncSaveState();

        const commit = () => {
          if (draft.savingAsync || draft.uploadPending || editImageWidget?.isPending()) return;
          const val = input.value.trim();
          const nextTitle = isPin ? val : val || el.title;
          const patch: Record<string, unknown> = {
            title: nextTitle,
            description: description.value.trim(),
          };
          const storedPinIcon = typeof firstProps.iconUrl === "string" ? firstProps.iconUrl : "";
          if (isPin && editImageWidget) {
            const rawIconUrl = editImageWidget.getValue();
            const nextIconUrl = normalizeAnnotationImageUrl(rawIconUrl);
            if (nextIconUrl) {
              patch.iconUrl = nextIconUrl;
              if (editSizeControl && (draft.iconSizeDirty || !storedPinIcon)) {
                patch.iconSize = editSizeControl.getValue();
              }
            } else {
              patch.iconUrl = "";
              patch.iconSize = undefined;
            }
          }
          const originalImageUrl =
            typeof firstProps.imageUrl === "string" ? firstProps.imageUrl.trim() : "";
          let imageChanged = false;
          if (isPlacedImage) {
            const nextImageUrl = normalizeAnnotationImageUrl(editImageWidget?.getValue() ?? "");
            if (!nextImageUrl) {
              editImageWidget?.setError(
                labels.imageUploadError || "Unsupported or invalid image file.",
              );
              editImageWidget?.focusInput();
              return;
            }
            imageChanged = nextImageUrl !== originalImageUrl;
            if (imageChanged) {
              patch.imageUrl = nextImageUrl;
            }
            patch.label = attachedLabelInput ? attachedLabelInput.value.trim() : "";
            if (!isExtentImage && editSizeControl && draft.iconSizeDirty) {
              patch.iconSize = editSizeControl.getValue();
            }
          }
          if (supportsColor) {
            patch.stroke = color.value;
            patch.fill = color.value;
            patch.pinColor = color.value;
            patch["text-color"] = color.value;
          }
          if (supportsWidth) patch["stroke-width"] = Number(width.value) || DEFAULT_WIDTH;
          if (el.type === "text") patch.text = nextTitle;

          const nextScalePct =
            isExtentImage && extentScaleControl ? extentScaleControl.getValue() : null;
          if (
            isExtentImage &&
            (imageChanged || (nextScalePct !== null && nextScalePct !== storedScale))
          ) {
            const overlayId = firstProps.overlayLayerId;
            const hasOverlay =
              typeof overlayId === "string" &&
              useAppStore
                .getState()
                .layers.some(
                  (candidate) => candidate.id === overlayId && candidate.source.type === "image",
                );
            if (!hasOverlay) {
              editImageWidget?.setError(
                labels.overlayMissing || "Linked image overlay layer was removed.",
              );
              return;
            }
          }

          const finalizeCommit = (resolvedOverlayUrl?: string) => {
            if (nextScalePct !== null) {
              patch.overlayScale = nextScalePct;
            }
            updateElementProps(
              el.id,
              patch,
              resolvedOverlayUrl ? { overlayImageUrl: resolvedOverlayUrl } : undefined,
            );
            if (nextScalePct !== null && nextScalePct !== storedScale) {
              resizeElementExtent(el.id, nextScalePct / storedScale);
            }
            clearEditing();
            update();
          };

          if (
            isExtentImage &&
            imageChanged &&
            typeof patch.imageUrl === "string" &&
            isSvgDataUrl(patch.imageUrl)
          ) {
            const nextSvgUrl = patch.imageUrl;
            const generation = nextOverlayEditGeneration(el.id);
            draft.savingAsync = true;
            syncSaveState();
            editImageWidget?.setError(null);
            void rasterizeSvgDataUrl(nextSvgUrl, PLACED_IMAGE_MAX_SIDE)
              .then((rasterUrl) => {
                if (activeSessionId !== editSessionId) return;
                draft.savingAsync = false;
                if (overlayImageEditGenerations.get(el.id) !== generation || editingId !== el.id) {
                  if (titleContainer.isConnected) syncSaveState();
                  else update();
                  return;
                }
                const overlayId = firstProps.overlayLayerId;
                const hasOverlay =
                  typeof overlayId === "string" &&
                  useAppStore
                    .getState()
                    .layers.some(
                      (candidate) =>
                        candidate.id === overlayId && candidate.source.type === "image",
                    );
                if (!hasOverlay) {
                  const errMsg = labels.overlayMissing || "Linked image overlay layer was removed.";
                  draft.errorMessage = errMsg;
                  if (titleContainer.isConnected) {
                    syncSaveState();
                    editImageWidget?.setError(errMsg);
                  } else {
                    update();
                  }
                  return;
                }
                finalizeCommit(rasterUrl);
              })
              .catch(() => {
                if (activeSessionId !== editSessionId) return;
                draft.savingAsync = false;
                if (overlayImageEditGenerations.get(el.id) !== generation) {
                  if (titleContainer.isConnected) syncSaveState();
                  else update();
                  return;
                }
                const errMsg = labels.imageUploadError || "Unsupported or invalid image file.";
                draft.errorMessage = errMsg;
                if (titleContainer.isConnected) {
                  syncSaveState();
                  editImageWidget?.setError(errMsg);
                } else {
                  update();
                }
              });
            return;
          }

          finalizeCommit();
        };
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") {
            clearEditing();
            update();
          }
        });
        titleContainer.appendChild(input);
        if (attachedLabelInput) titleContainer.appendChild(attachedLabelInput);
        titleContainer.appendChild(description);
        if (editImageWidget) titleContainer.appendChild(editImageWidget.root);
        if (editSizeControl) titleContainer.appendChild(editSizeControl.row);
        if (extentScaleControl) titleContainer.appendChild(extentScaleControl.row);
        if (supportsColor) titleContainer.appendChild(color);
        if (supportsWidth) titleContainer.appendChild(width);
        titleContainer.addEventListener("keydown", (e) => {
          if (e.key === "Escape") {
            clearEditing();
            update();
          }
        });
        const editFooter = document.createElement("div");
        editFooter.style.cssText = "display: flex; align-items: center; gap: 8px;";
        save.onclick = commit;
        const cancelEdit = document.createElement("button");
        cancelEdit.type = "button";
        cancelEdit.textContent = labels.cancel;
        cancelEdit.style.cssText =
          "border: none; background: none; cursor: pointer; color: var(--geolibre-fg-muted, #6b7280); font-size: 12px; padding: 2px;";
        cancelEdit.onclick = () => {
          clearEditing();
          update();
        };
        editFooter.append(save, cancelEdit);
        titleContainer.appendChild(editFooter);
        setTimeout(() => input.focus(), 10);
      } else {
        const t = document.createElement("span");
        t.style.fontWeight = "500";
        t.textContent = el.title;
        titleContainer.appendChild(t);
        titleContainer.addEventListener("dblclick", (e) => {
          e.stopPropagation();
          startEditing(el.id);
          update();
        });
        titleContainer.addEventListener("click", () => {
          zoomToElementFeatures(el.features);
        });
      }

      const ctrl = document.createElement("div");
      ctrl.style.cssText =
        "display:flex; align-items:center; justify-content:flex-end; gap:2px; flex:0 1 auto; min-width:0; max-width:100%;";
      const actionButtonStyle =
        "border:none; background:none; cursor:pointer; width:26px; height:26px; flex:0 0 26px; display:inline-flex; align-items:center; justify-content:center; color:var(--geolibre-fg-muted,#9ca3af); padding:0; line-height:1;";

      const edit = document.createElement("button");
      edit.textContent = "✎";
      edit.title = labels.edit;
      edit.setAttribute("aria-label", labels.edit);
      edit.style.cssText = `${actionButtonStyle} font-size:18px;`;
      edit.onclick = (e) => {
        e.stopPropagation();
        if (editingId === el.id) {
          clearEditing();
        } else {
          startEditing(el.id);
        }
        update();
      };
      ctrl.appendChild(edit);

      const move = document.createElement("button");
      move.textContent = "⌖";
      move.title = labels.move;
      move.setAttribute("aria-label", labels.move);
      move.style.cssText = `${actionButtonStyle} font-size:19px;`;
      move.onclick = (e) => {
        e.stopPropagation();
        movingAnnotationId = el.id;
        boundMap?.getCanvas().style.setProperty("cursor", "crosshair");
      };
      ctrl.appendChild(move);

      const up = document.createElement("button");
      up.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="18 15 12 9 6 15"/></svg>`;
      up.title = labels.moveUp;
      up.style.cssText = actionButtonStyle;
      up.disabled = index === 0;
      up.addEventListener("click", (e) => {
        e.stopPropagation();
        reorderElements(el.id, "up");
      });
      ctrl.appendChild(up);

      const down = document.createElement("button");
      down.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>`;
      down.title = labels.moveDown;
      down.style.cssText = actionButtonStyle;
      down.disabled = index === elements.length - 1;
      down.addEventListener("click", (e) => {
        e.stopPropagation();
        reorderElements(el.id, "down");
      });
      ctrl.appendChild(down);

      const vis = document.createElement("button");
      vis.innerHTML = el.visible
        ? `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`
        : `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`;
      vis.title = el.visible ? "Hide" : "Show";
      vis.style.cssText = actionButtonStyle;
      vis.addEventListener("click", (e) => {
        e.stopPropagation();
        updateElementProps(el.id, { visible: !el.visible });
      });
      ctrl.appendChild(vis);

      const otherLayers = store.layers.filter(
        (candidate) => isAnnotationLayer(candidate) && candidate.id !== layer?.id,
      );
      if (otherLayers.length > 0) {
        const transferPicker = document.createElement("div");
        transferPicker.style.cssText = "position:relative; width:32px; flex:0 0 32px;";
        const transfer = document.createElement("button");
        transfer.type = "button";
        transfer.textContent = "↪";
        transfer.title = labels.moveToLayer;
        transfer.setAttribute("aria-label", labels.moveToLayer);
        transfer.setAttribute("aria-haspopup", "menu");
        transfer.setAttribute("aria-expanded", "false");
        transfer.style.cssText =
          "width:32px; height:26px; flex:0 0 32px; border:1px solid var(--geolibre-border,#d1d5db); border-radius:4px; background:var(--geolibre-bg,#fff); color:inherit; cursor:pointer;";
        const transferMenu = document.createElement("div");
        transferMenu.hidden = true;
        transferMenu.setAttribute("role", "menu");
        transferMenu.style.cssText =
          "position:absolute; top:calc(100% + 4px); right:0; z-index:100; min-width:150px; padding:4px; display:flex; flex-direction:column; gap:2px; border:1px solid var(--geolibre-border,#d1d5db); border-radius:5px; background:var(--geolibre-bg,#fff); color:inherit; box-shadow:0 6px 18px rgba(0,0,0,.2);";
        for (const target of otherLayers) {
          const option = document.createElement("button");
          option.type = "button";
          option.setAttribute("role", "menuitem");
          option.textContent = target.name;
          option.style.cssText =
            "width:100%; padding:6px 8px; border:0; border-radius:4px; background:transparent; color:inherit; cursor:pointer; text-align:left; white-space:nowrap;";
          option.onclick = () => {
            if (layer) moveElementToLayer(el.id, layer.id, target.id);
          };
          transferMenu.appendChild(option);
        }
        transfer.onclick = () => {
          transferMenu.hidden = !transferMenu.hidden;
          transfer.setAttribute("aria-expanded", String(!transferMenu.hidden));
        };
        transferPicker.addEventListener("focusout", (event) => {
          if (!transferPicker.contains((event as FocusEvent).relatedTarget as Node | null)) {
            transferMenu.hidden = true;
            transfer.setAttribute("aria-expanded", "false");
          }
        });
        transferPicker.append(transfer, transferMenu);
        ctrl.appendChild(transferPicker);
      }

      const del = document.createElement("button");
      del.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>`;
      del.title = labels.deleteElement;
      del.style.cssText = `${actionButtonStyle} color:hsl(var(--destructive));`;
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        deleteElementById(el.id);
      });
      ctrl.appendChild(del);

      if (isEditing) {
        const editHeader = document.createElement("div");
        editHeader.style.cssText =
          "display: flex; align-items: center; justify-content: space-between; gap: 6px;";
        const editHeaderLeft = document.createElement("div");
        editHeaderLeft.style.cssText =
          "display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1;";
        const editHeaderTitle = document.createElement("span");
        editHeaderTitle.style.cssText =
          "font-weight: 600; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;";
        editHeaderTitle.textContent = el.title;
        editHeaderLeft.append(icon, editHeaderTitle);
        editHeader.append(editHeaderLeft, ctrl);
        row.append(editHeader, titleContainer);
      } else {
        row.append(icon, titleContainer, ctrl);
      }
      list.appendChild(row);
    });

    container.appendChild(list);
  };

  update();
  const unsub = useAppStore.subscribe((state, previous) => {
    if (state.layers !== previous.layers || state.selectedLayerId !== previous.selectedLayerId) {
      update();
    }
  });
  return () => {
    unsub();
    movingAnnotationId = null;
    if (boundMap) boundMap.getCanvas().style.cursor = activeTool ? "crosshair" : "";
  };
}

function getGlyphIcon(type: string): string {
  switch (type) {
    case "pin":
      return TOOL_ICONS.pin;
    case "sticky_note":
      return TOOL_ICONS.sticky_note;
    case "placed_image":
      return TOOL_ICONS.placed_image;
    case "text":
      return TOOL_ICONS.text;
    case "arrow":
    case "arrowhead":
      return TOOL_ICONS.arrow;
    case "highlight":
      return TOOL_ICONS.rectangle;
    case "freehand":
    case "line":
      return TOOL_ICONS.freehand;
    default:
      return TOOL_ICONS.pin;
  }
}

function zoomToElementFeatures(features: Feature[]): void {
  const map = boundMap;
  if (!map || !features.length) return;
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  const processCoord = (c: Position) => {
    minX = Math.min(minX, c[0]);
    minY = Math.min(minY, c[1]);
    maxX = Math.max(maxX, c[0]);
    maxY = Math.max(maxY, c[1]);
  };
  for (const f of features) {
    if (f.geometry.type === "Point") {
      processCoord(f.geometry.coordinates);
    } else if (f.geometry.type === "LineString") {
      f.geometry.coordinates.forEach(processCoord);
    } else if (f.geometry.type === "Polygon") {
      f.geometry.coordinates.flatMap((r) => r).forEach(processCoord);
    }
  }
  if (!Number.isFinite(minX)) return;
  if (minX === maxX && minY === maxY) {
    map.flyTo({ center: [minX, minY], zoom: 15 });
  } else {
    map.fitBounds(
      [
        [minX, minY],
        [maxX, maxY],
      ],
      { padding: 40 },
    );
  }
}

const overlayImageEditGenerations = new Map<string, number>();

function nextOverlayEditGeneration(annotationId: string): number {
  const next = (overlayImageEditGenerations.get(annotationId) ?? 0) + 1;
  overlayImageEditGenerations.set(annotationId, next);
  return next;
}

export function updateElementProps(
  annotationId: string,
  newProps: Record<string, unknown>,
  options?: { overlayImageUrl?: string },
): void {
  const store = useAppStore.getState();
  const layer =
    store.layers.find(
      (candidate) =>
        isAnnotationLayer(candidate) &&
        candidate.geojson?.features.some(
          (feature) =>
            (feature.properties as Record<string, unknown> | null)?.annotationId === annotationId,
        ),
    ) ?? findAnnotationLayer(store.layers);
  if (!layer || !layer.geojson) return;
  const updatedFeatures = layer.geojson.features.map((f) => {
    const props = f.properties as Record<string, unknown>;
    if (props && props.annotationId === annotationId) {
      const merged: Record<string, unknown> = { ...props, ...newProps };
      for (const [k, v] of Object.entries(newProps)) {
        if (v === undefined) delete merged[k];
      }
      return { ...f, properties: merged };
    }
    return f;
  });
  store.updateLayer(layer.id, {
    geojson: { ...layer.geojson, features: updatedFeatures },
  });

  // Cascade visibility, title, and image updates to the linked overlay layer (extent-placed images).
  const feature = layer.geojson.features.find(
    (f) => (f.properties as Record<string, unknown>)?.annotationId === annotationId,
  );
  const overlayId = (feature?.properties as Record<string, unknown>)?.overlayLayerId;
  if (typeof overlayId !== "string") return;

  if ("visible" in newProps) {
    store.setLayerVisibility(overlayId, newProps.visible !== false);
  }
  if (typeof newProps.title === "string" && newProps.title.trim()) {
    const overlay = useAppStore.getState().layers.find((candidate) => candidate.id === overlayId);
    if (overlay) {
      store.updateLayer(overlayId, { name: newProps.title.trim() });
    }
  }
  const normalizedImageUrl =
    typeof newProps.imageUrl === "string" ? normalizeAnnotationImageUrl(newProps.imageUrl) : null;
  if (normalizedImageUrl) {
    const generation = nextOverlayEditGeneration(annotationId);
    const applyOverlayUrl = (resolvedUrl: string) => {
      if (overlayImageEditGenerations.get(annotationId) !== generation) return;
      const currentStore = useAppStore.getState();
      const overlay = currentStore.layers.find((candidate) => candidate.id === overlayId);
      if (overlay?.source.type !== "image") return;
      if (overlay.source.url === resolvedUrl) return;
      currentStore.updateLayer(overlay.id, {
        source: { ...overlay.source, url: resolvedUrl },
      });
    };
    const normalizedOverlayUrl = options?.overlayImageUrl
      ? normalizeAnnotationImageUrl(options.overlayImageUrl)
      : null;
    if (normalizedOverlayUrl) {
      applyOverlayUrl(normalizedOverlayUrl);
    } else if (isSvgDataUrl(normalizedImageUrl)) {
      void rasterizeSvgDataUrl(normalizedImageUrl, PLACED_IMAGE_MAX_SIDE)
        .then(applyOverlayUrl)
        .catch(() => {
          // Do not overwrite a valid raster overlay with a broken raw SVG URL.
        });
    } else {
      applyOverlayUrl(normalizedImageUrl);
    }
  }
}

/**
 * Scale an extent-placed image annotation's linked image overlay around its
 * geographic center by `scaleFactor` (clamped to `[1 / 16, 16]` to cover the
 * full 25% to 400% slider range).
 */
export function resizeElementExtent(annotationId: string, scaleFactor: number): void {
  if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) return;
  const clamped = Math.min(16, Math.max(1 / 16, scaleFactor));
  const store = useAppStore.getState();
  const layer = store.layers.find(
    (candidate) =>
      isAnnotationLayer(candidate) &&
      candidate.geojson?.features.some(
        (feature) =>
          (feature.properties as Record<string, unknown> | null)?.annotationId === annotationId,
      ),
  );
  const target = layer?.geojson?.features.find(
    (feature) =>
      (feature.properties as Record<string, unknown> | null)?.annotationId === annotationId,
  );
  const overlayId = (target?.properties as Record<string, unknown> | null)?.overlayLayerId;
  if (typeof overlayId !== "string") return;
  const overlay = store.layers.find((candidate) => candidate.id === overlayId);
  if (overlay?.source.type !== "image" || !Array.isArray(overlay.source.coordinates)) return;
  const coords = overlay.source.coordinates;
  if (coords.length !== 4) return;
  const cx = coords.reduce((sum, [lng]) => sum + lng, 0) / coords.length;
  const cy = coords.reduce((sum, [, lat]) => sum + lat, 0) / coords.length;
  const scaled: [number, number][] = coords.map(([lng, lat]) => [
    cx + (lng - cx) * clamped,
    cy + (lat - cy) * clamped,
  ]);
  const lngs = scaled.map(([lng]) => lng);
  const lats = scaled.map(([, lat]) => lat);
  store.updateLayer(overlay.id, {
    source: { ...overlay.source, coordinates: scaled },
    metadata: {
      ...overlay.metadata,
      bounds: [Math.min(...lngs), Math.min(...lats), Math.max(...lngs), Math.max(...lats)],
    },
  });
}

/** Translate every geometry belonging to an annotation so its centre lands at the clicked point. */
export function moveElementTo(annotationId: string, lngLat: maplibregl.LngLat): void {
  const store = useAppStore.getState();
  const layer = store.layers.find(
    (candidate) =>
      isAnnotationLayer(candidate) &&
      candidate.geojson?.features.some(
        (feature) =>
          (feature.properties as Record<string, unknown> | null)?.annotationId === annotationId,
      ),
  );
  if (!layer?.geojson) return;
  const targets = layer.geojson.features.filter(
    (feature) =>
      (feature.properties as Record<string, unknown> | null)?.annotationId === annotationId,
  );
  const positions: Position[] = [];
  const collect = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    if (typeof value[0] === "number" && typeof value[1] === "number") {
      positions.push(value as Position);
      return;
    }
    value.forEach(collect);
  };
  targets.forEach((feature) => {
    if (feature.geometry.type !== "GeometryCollection") collect(feature.geometry.coordinates);
  });
  if (!positions.length) return;
  const bounds = positions.reduce(
    ([minX, minY, maxX, maxY], [x, y]) => [
      Math.min(minX, x),
      Math.min(minY, y),
      Math.max(maxX, x),
      Math.max(maxY, y),
    ],
    [Infinity, Infinity, -Infinity, -Infinity],
  );
  const centre: Position = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
  const dx = lngLat.lng - centre[0];
  const dy = lngLat.lat - centre[1];
  const overlayIds = new Set(
    targets
      .map((feature) => (feature.properties as Record<string, unknown> | null)?.overlayLayerId)
      .filter((id): id is string => typeof id === "string"),
  );
  const translate = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    if (typeof value[0] === "number" && typeof value[1] === "number") {
      return [value[0] + dx, value[1] + dy, ...value.slice(2)];
    }
    return value.map(translate);
  };
  store.updateLayer(layer.id, {
    geojson: {
      ...layer.geojson,
      features: layer.geojson.features.map((feature) =>
        (feature.properties as Record<string, unknown> | null)?.annotationId === annotationId &&
        feature.geometry.type !== "GeometryCollection"
          ? {
              ...feature,
              geometry: {
                ...feature.geometry,
                coordinates: translate(feature.geometry.coordinates),
              },
            }
          : feature,
      ) as Feature[],
    },
  });
  for (const overlayId of overlayIds) {
    const overlay = useAppStore.getState().layers.find((candidate) => candidate.id === overlayId);
    if (overlay?.source.type !== "image" || !Array.isArray(overlay.source.coordinates)) continue;
    store.updateLayer(overlay.id, {
      source: {
        ...overlay.source,
        coordinates: overlay.source.coordinates.map(([lng, lat]) => [lng + dx, lat + dy]),
      },
      metadata: {
        ...overlay.metadata,
        ...(Array.isArray(overlay.metadata.bounds) && overlay.metadata.bounds.length === 4
          ? {
              bounds: [
                Number(overlay.metadata.bounds[0]) + dx,
                Number(overlay.metadata.bounds[1]) + dy,
                Number(overlay.metadata.bounds[2]) + dx,
                Number(overlay.metadata.bounds[3]) + dy,
              ],
            }
          : {}),
      },
    });
  }
}

/** Move a grouped annotation between tagged annotation layers. */
export function moveElementToLayer(
  annotationId: string,
  sourceLayerId: string,
  targetLayerId: string,
): void {
  const store = useAppStore.getState();
  const source = store.layers.find(
    (layer) => layer.id === sourceLayerId && isAnnotationLayer(layer),
  );
  const target = store.layers.find(
    (layer) => layer.id === targetLayerId && isAnnotationLayer(layer),
  );
  if (!source?.geojson || !target?.geojson || source.id === target.id) return;
  const moved = source.geojson.features.filter(
    (feature) =>
      (feature.properties as Record<string, unknown> | null)?.annotationId === annotationId,
  );
  if (!moved.length) return;
  store.updateLayer(target.id, {
    geojson: {
      ...target.geojson,
      features: [...target.geojson.features, ...moved],
    },
  });
  const remaining = source.geojson.features.filter(
    (feature) =>
      (feature.properties as Record<string, unknown> | null)?.annotationId !== annotationId,
  );
  if (remaining.length === 0) {
    store.removeLayer(source.id);
    if (annotationLayerId === source.id) annotationLayerId = target.id;
  } else {
    store.updateLayer(source.id, {
      geojson: { ...source.geojson, features: remaining },
    });
  }
}

export function reorderElements(annotationId: string, direction: "up" | "down"): void {
  const store = useAppStore.getState();
  const layer = findAnnotationLayer(store.layers);
  if (!layer || !layer.geojson) return;

  const features = layer.geojson.features;
  const ids: string[] = [];
  for (const f of features) {
    const id = String((f.properties as Record<string, unknown>)?.annotationId || "");
    if (id && !ids.includes(id)) ids.push(id);
  }

  const idx = ids.indexOf(annotationId);
  if (idx === -1) return;
  const targetIdx = direction === "up" ? idx - 1 : idx + 1;
  if (targetIdx < 0 || targetIdx >= ids.length) return;

  const temp = ids[idx];
  ids[idx] = ids[targetIdx];
  ids[targetIdx] = temp;

  const grouped = new Map<string, Feature[]>();
  for (const f of features) {
    const id = String((f.properties as Record<string, unknown>)?.annotationId || "");
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id)!.push(f);
  }

  const reorderedFeatures: Feature[] = [];
  for (const id of ids) {
    const list = grouped.get(id);
    if (list) reorderedFeatures.push(...list);
  }

  store.updateLayer(layer.id, {
    geojson: { ...layer.geojson, features: reorderedFeatures },
  });
}

export function deleteElementById(annotationId: string): void {
  const store = useAppStore.getState();
  const layer = findAnnotationLayer(store.layers);
  if (!layer || !layer.geojson) return;

  // Cascade deletion to a linked overlay layer (extent-placed images).
  const target = layer.geojson.features.find(
    (f) => (f.properties as Record<string, unknown>)?.annotationId === annotationId,
  );
  const overlayId = (target?.properties as Record<string, unknown>)?.overlayLayerId;
  if (typeof overlayId === "string") {
    store.removeLayer(overlayId);
  }

  const remaining = layer.geojson.features.filter(
    (f) => (f.properties as Record<string, unknown>)?.annotationId !== annotationId,
  );
  if (remaining.length === 0) {
    store.removeLayer(layer.id);
    annotationLayerId = null;
  } else {
    store.updateLayer(layer.id, {
      geojson: { ...layer.geojson, features: remaining },
    });
  }
}

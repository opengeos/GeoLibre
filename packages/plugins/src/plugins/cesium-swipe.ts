import { useAppStore, type GeoLibreLayer } from "@geolibre/core";
import type { CesiumSceneHandle } from "@geolibre/map";
import type { SwipeState } from "maplibre-gl-swipe";
import {
  createPluginTranslator,
  pluginDisplayTitle,
  type PluginTranslate,
} from "../plugin-i18n";
import { SWIPE_PLUGIN_ID } from "../plugin-ids";
import type { GeoLibreAppAPI } from "../types";

export type CesiumSplitSide = "left" | "right" | "none";

const CESIUM_SWIPEABLE_LAYER_TYPES: ReadonlySet<string> = new Set([
  "raster",
  "xyz",
  "wms",
  "wmts",
  "cog",
  "zarr",
  "pmtiles",
  "mbtiles",
  "image",
  "3d-tiles",
]);

const NON_SWIPEABLE_SOURCE_KINDS: ReadonlySet<string> = new Set([
  "cesium-kml",
  "czml",
]);

const DIVIDER_CLASS = "geolibre-cesium-swipe-divider";
const HANDLE_CLASS = "geolibre-cesium-swipe-handle";
const DEFAULT_POSITION = 50;

/**
 * Whether a store layer can be clipped by Cesium's native vertical split
 * (`ImageryLayer.splitDirection` or `Cesium3DTileset.splitDirection`).
 * Vector GeoJSON layers and vector PMTiles/MBTiles archives stay full-globe
 * because Cesium entities and shared vector drapes cannot be split per layer.
 */
export function isCesiumSwipeableLayer(layer: GeoLibreLayer): boolean {
  if (!CESIUM_SWIPEABLE_LAYER_TYPES.has(layer.type)) return false;
  if (layer.type === "pmtiles" || layer.type === "mbtiles") {
    const rasterArchive =
      layer.metadata?.tileType === "raster" || layer.source?.type === "raster";
    if (!rasterArchive) return false;
  }
  const sourceKind =
    typeof layer.metadata?.sourceKind === "string"
      ? layer.metadata.sourceKind
      : "";
  if (NON_SWIPEABLE_SOURCE_KINDS.has(sourceKind)) return false;
  return true;
}

/** Whether a swipeable globe layer is an imagery layer (vs. 3D Tiles). */
export function isCesiumImagerySwipeLayer(layer: GeoLibreLayer): boolean {
  return isCesiumSwipeableLayer(layer) && layer.type !== "3d-tiles";
}

/**
 * Convert Left / Right layer selections into Cesium per-layer split directions:
 * - Left only -> `"left"`
 * - Right only -> `"right"`
 * - Both or neither -> `"none"`
 */
export function computeCesiumSplitDirections(
  leftLayers: readonly string[],
  rightLayers: readonly string[],
  storeLayers: readonly GeoLibreLayer[] = []
): Map<string, CesiumSplitSide> {
  const leftSet = new Set(leftLayers);
  const rightSet = new Set(rightLayers);
  const allIds = new Set<string>([...leftSet, ...rightSet]);
  for (const layer of storeLayers) {
    if (isCesiumSwipeableLayer(layer)) allIds.add(layer.id);
  }
  const sides = new Map<string, CesiumSplitSide>();
  for (const id of allIds) {
    const inLeft = leftSet.has(id);
    const inRight = rightSet.has(id);
    if (inLeft && !inRight) sides.set(id, "left");
    else if (!inLeft && inRight) sides.set(id, "right");
    else sides.set(id, "none");
  }
  return sides;
}

/**
 * Default Left-side layer selection on initial activation when no saved state
 * exists: selects the topmost visible imagery layer so the user immediately
 * gets an overlay-vs-basemap swipe. Falls back to the topmost visible 3D Tiles
 * layer when no imagery layer is visible.
 */
export function pickDefaultCesiumLeftLayers(
  layers: readonly GeoLibreLayer[]
): string[] {
  const visibleImagery = layers.filter(
    (layer) => layer.visible !== false && isCesiumImagerySwipeLayer(layer)
  );
  if (visibleImagery.length > 0) {
    return [visibleImagery[visibleImagery.length - 1].id];
  }
  const visibleSwipeable = layers.filter(
    (layer) => layer.visible !== false && isCesiumSwipeableLayer(layer)
  );
  if (visibleSwipeable.length > 0) {
    return [visibleSwipeable[visibleSwipeable.length - 1].id];
  }
  return [];
}

function clampPosition(position: number): number {
  if (!Number.isFinite(position)) return DEFAULT_POSITION;
  return Math.min(100, Math.max(0, position));
}

function buildInitialState(
  savedState: SwipeState | null | undefined,
  layers: readonly GeoLibreLayer[]
): SwipeState {
  if (savedState) {
    return {
      orientation: "vertical",
      position: clampPosition(savedState.position),
      collapsed: Boolean(savedState.collapsed),
      active: savedState.active !== false,
      leftLayers: [...savedState.leftLayers],
      rightLayers: [...savedState.rightLayers],
      isDragging: false,
    };
  }
  return {
    orientation: "vertical",
    position: DEFAULT_POSITION,
    collapsed: false,
    active: true,
    leftLayers: pickDefaultCesiumLeftLayers(layers),
    rightLayers: [],
    isDragging: false,
  };
}

/**
 * Native Cesium globe Layer Swipe controller.
 *
 * Drives `globe.scene.splitPosition` and `globe.setLayerSplitDirections()`,
 * mounts an interactive vertical divider over the globe canvas container, and
 * renders a right-docked layer assignment panel inside the shared swipe panel
 * slot.
 */
export class CesiumSwipeController {
  private state: SwipeState;
  private dividerEl: HTMLDivElement | null = null;
  private handleEl: HTMLDivElement | null = null;
  private panelContainer: HTMLElement | null = null;
  private positionLabelEl: HTMLElement | null = null;
  private unsubscribeStore: (() => void) | null = null;
  private detachDragListeners: (() => void) | null = null;
  private unregisterPanel: (() => void) | null = null;
  private disposed = false;

  private readonly tr: PluginTranslate;

  constructor(
    private readonly app: GeoLibreAppAPI,
    private readonly panelId: string,
    initialState?: SwipeState | null
  ) {
    this.tr = createPluginTranslator(app, SWIPE_PLUGIN_ID);
    this.state = buildInitialState(initialState, useAppStore.getState().layers);
  }

  private getGlobe(): CesiumSceneHandle | null {
    const globe = this.app.getCesiumScene?.() ?? null;
    if (!globe || globe.viewer?.isDestroyed?.()) return null;
    return globe;
  }

  /** Activate the controller, register and open its right panel, and apply split state. */
  mount(): boolean {
    if (!this.app.registerRightPanel || !this.app.openRightPanel) return false;
    if (!this.getGlobe()) return false;

    this.unregisterPanel =
      this.app.registerRightPanel({
        id: this.panelId,
        title: pluginDisplayTitle(this.app, SWIPE_PLUGIN_ID, "Layer swipe"),
        dock: "replace-style",
        defaultWidth: 320,
        deactivatePluginOnClose: true,
        render: (container) => {
          this.panelContainer = container;
          this.renderPanel();
          return () => {
            if (this.panelContainer === container) {
              this.panelContainer = null;
              this.positionLabelEl = null;
            }
          };
        },
      }) ?? null;

    if (!this.app.openRightPanel(this.panelId)) {
      this.destroy();
      return false;
    }

    this.unsubscribeStore = useAppStore.subscribe((next, prev) => {
      if (this.disposed || next.layers === prev.layers) return;
      this.applyToGlobe();
      this.renderPanel();
    });

    this.applyToGlobe();
    return true;
  }

  /** Return a JSON-safe snapshot of the current swipe state. */
  getState(): SwipeState {
    return {
      orientation: "vertical",
      position: this.state.position,
      collapsed: this.state.collapsed,
      active: this.state.active,
      leftLayers: [...this.state.leftLayers],
      rightLayers: [...this.state.rightLayers],
      isDragging: false,
    };
  }

  /** Replace the live swipe state (e.g. from project restore or reset). */
  applyState(nextState: SwipeState | null): void {
    this.state = buildInitialState(nextState, useAppStore.getState().layers);
    this.applyToGlobe();
    this.renderPanel();
  }

  /** Update the split position in percent (`0..100`). */
  setPosition(position: number): void {
    const clamped = clampPosition(position);
    if (clamped === this.state.position) return;
    this.state.position = clamped;
    this.syncSplitPosition();
    this.updateDividerPosition();
    if (this.positionLabelEl) {
      this.positionLabelEl.textContent = `${Math.round(this.state.position)}%`;
    }
  }

  /** Enable or disable the split view without deactivating the plugin. */
  setActive(active: boolean): void {
    if (this.state.active === active) return;
    this.state.active = active;
    this.applyToGlobe();
    this.renderPanel();
  }

  /** Toggle whether `layerId` is included on the `"left"` or `"right"` side. */
  setLayerSideChecked(
    layerId: string,
    side: "left" | "right",
    checked: boolean
  ): void {
    const key = side === "left" ? "leftLayers" : "rightLayers";
    const current = this.state[key];
    const exists = current.includes(layerId);
    if (checked && !exists) {
      this.state[key] = [...current, layerId];
    } else if (!checked && exists) {
      this.state[key] = current.filter((id) => id !== layerId);
    } else {
      return;
    }
    this.applyToGlobe();
    this.renderPanel();
  }

  /** Reset split position to 50%. */
  resetPosition(): void {
    this.setPosition(DEFAULT_POSITION);
  }

  /** Return the mounted divider element (if currently visible/attached). */
  getDividerElement(): HTMLDivElement | null {
    return this.dividerEl;
  }

  /** Tear down the divider, reset Cesium split state, unsubscribe, and close the panel. */
  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeStore?.();
    this.unsubscribeStore = null;
    this.unmountDivider();
    this.resetGlobeSplit();
    this.panelContainer = null;
    this.positionLabelEl = null;
    this.app.closeRightPanel?.(this.panelId);
    this.unregisterPanel?.();
    this.unregisterPanel = null;
  }

  private resetGlobeSplit(): void {
    const globe = this.getGlobe();
    if (!globe) return;
    globe.scene.splitPosition = 0;
    globe.setLayerSplitDirections?.(null);
    globe.requestRender?.();
  }

  private syncSplitPosition(): void {
    const globe = this.getGlobe();
    if (!globe || !this.state.active) return;
    globe.scene.splitPosition = clampPosition(this.state.position) / 100;
    globe.requestRender?.();
  }

  private applyToGlobe(): void {
    const globe = this.getGlobe();
    if (!globe) return;
    if (!this.state.active) {
      this.unmountDivider();
      this.resetGlobeSplit();
      return;
    }
    globe.scene.splitPosition = clampPosition(this.state.position) / 100;
    const sides = computeCesiumSplitDirections(
      this.state.leftLayers,
      this.state.rightLayers,
      useAppStore.getState().layers
    );
    globe.setLayerSplitDirections?.(sides);
    globe.requestRender?.();
    this.mountOrUpdateDivider();
  }

  private mountOrUpdateDivider(): void {
    if (typeof document === "undefined") return;
    const globe = this.getGlobe();
    const host = globe?.canvas?.parentElement;
    if (!host) return;

    if (this.dividerEl && this.dividerEl.parentElement === host) {
      this.updateDividerPosition();
      return;
    }

    this.unmountDivider();

    const divider = document.createElement("div");
    divider.className = DIVIDER_CLASS;
    divider.style.cssText =
      "position:absolute;top:0;bottom:0;width:18px;transform:translateX(-50%);z-index:5;" +
      "cursor:ew-resize;touch-action:none;user-select:none;pointer-events:auto;";

    const line = document.createElement("div");
    line.style.cssText =
      "position:absolute;top:0;bottom:0;left:50%;width:2px;transform:translateX(-50%);" +
      "background:rgba(255,255,255,0.95);box-shadow:0 0 6px rgba(0,0,0,0.55);pointer-events:none;";

    const handle = document.createElement("div");
    handle.className = HANDLE_CLASS;
    handle.setAttribute("role", "slider");
    handle.setAttribute("tabindex", "0");
    handle.setAttribute(
      "aria-label",
      this.tr("dividerLabel", "Layer swipe divider")
    );
    handle.setAttribute("aria-orientation", "horizontal");
    handle.setAttribute("aria-valuemin", "0");
    handle.setAttribute("aria-valuemax", "100");
    handle.style.cssText =
      "position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);" +
      "width:34px;height:34px;border-radius:50%;display:flex;align-items:center;justify-content:center;" +
      "background:rgba(15,23,42,0.88);color:#ffffff;border:2px solid rgba(255,255,255,0.95);" +
      "box-shadow:0 2px 8px rgba(0,0,0,0.45);cursor:ew-resize;outline-offset:2px;";
    handle.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">' +
      '<path d="M5.5 3.5L2 8l3.5 4.5M10.5 3.5L14 8l-3.5 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
      "</svg>";

    divider.append(line, handle);

    const updateFromClientX = (clientX: number) => {
      const rect = host.getBoundingClientRect();
      if (!rect || rect.width <= 0) return;
      const pct = ((clientX - rect.left) / rect.width) * 100;
      this.setPosition(pct);
    };

    const stopDragging = () => {
      this.state.isDragging = false;
      this.detachDragListeners?.();
      this.detachDragListeners = null;
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== undefined && event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      this.state.isDragging = true;
      if (
        typeof divider.setPointerCapture === "function" &&
        Number.isFinite(event.pointerId)
      ) {
        try {
          divider.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic pointer events in tests may not have an active pointer id.
        }
      }
      updateFromClientX(event.clientX);
      const view =
        divider.ownerDocument?.defaultView ??
        (typeof window !== "undefined" ? window : null);
      const onMove = (moveEvent: PointerEvent) => {
        if (!this.state.isDragging) return;
        moveEvent.preventDefault();
        updateFromClientX(moveEvent.clientX);
      };
      const onUp = () => stopDragging();
      view?.addEventListener("pointermove", onMove);
      view?.addEventListener("pointerup", onUp);
      view?.addEventListener("pointercancel", onUp);
      divider.addEventListener("pointermove", onMove);
      divider.addEventListener("pointerup", onUp);
      divider.addEventListener("pointercancel", onUp);
      this.detachDragListeners = () => {
        view?.removeEventListener("pointermove", onMove);
        view?.removeEventListener("pointerup", onUp);
        view?.removeEventListener("pointercancel", onUp);
        divider.removeEventListener("pointermove", onMove);
        divider.removeEventListener("pointerup", onUp);
        divider.removeEventListener("pointercancel", onUp);
      };
    };

    const onKeyDown = (event: KeyboardEvent) => {
      const step = event.shiftKey ? 10 : 2;
      switch (event.key) {
        case "ArrowLeft":
          event.preventDefault();
          this.setPosition(this.state.position - step);
          break;
        case "ArrowRight":
          event.preventDefault();
          this.setPosition(this.state.position + step);
          break;
        case "PageDown":
          event.preventDefault();
          this.setPosition(this.state.position - 10);
          break;
        case "PageUp":
          event.preventDefault();
          this.setPosition(this.state.position + 10);
          break;
        case "Home":
          event.preventDefault();
          this.setPosition(0);
          break;
        case "End":
          event.preventDefault();
          this.setPosition(100);
          break;
      }
    };

    divider.addEventListener("pointerdown", onPointerDown);
    handle.addEventListener("keydown", onKeyDown);

    host.appendChild(divider);
    this.dividerEl = divider;
    this.handleEl = handle;
    this.updateDividerPosition();
  }

  private updateDividerPosition(): void {
    if (!this.dividerEl) return;
    const pct = clampPosition(this.state.position);
    this.dividerEl.style.left = `${pct}%`;
    this.handleEl?.setAttribute("aria-valuenow", String(Math.round(pct)));
  }

  private unmountDivider(): void {
    this.state.isDragging = false;
    this.detachDragListeners?.();
    this.detachDragListeners = null;
    this.dividerEl?.remove();
    this.dividerEl = null;
    this.handleEl = null;
  }

  private renderPanel(): void {
    const container = this.panelContainer;
    if (!container || typeof document === "undefined") return;

    const activeEl = container.ownerDocument?.activeElement as
      | (HTMLElement & { dataset?: DOMStringMap })
      | null;
    const hadFocus = Boolean(activeEl && container.contains(activeEl));
    const focusControl = hadFocus ? activeEl?.dataset?.control : undefined;
    const focusSide = hadFocus ? activeEl?.dataset?.side : undefined;
    const focusLayerId =
      hadFocus && focusSide
        ? (activeEl?.closest?.("[data-layer-id]") as HTMLElement | null)
            ?.dataset?.layerId
        : undefined;
    let nextFocusEl: HTMLElement | null = null;

    const root = document.createElement("div");
    root.className = "geolibre-cesium-swipe-panel";
    root.style.cssText =
      "display:flex;flex-direction:column;gap:12px;padding:12px;height:100%;box-sizing:border-box;" +
      "font-size:12px;color:hsl(var(--foreground));overflow-y:auto;";

    // Controls bar: Active toggle + position readout + Reset 50% button.
    const controlsRow = document.createElement("div");
    controlsRow.style.cssText =
      "display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;" +
      "border:1px solid hsl(var(--border));border-radius:6px;";

    const activeLabel = document.createElement("label");
    activeLabel.style.cssText =
      "display:inline-flex;align-items:center;gap:6px;font-weight:500;cursor:pointer;user-select:none;";
    const activeCheckbox = document.createElement("input");
    activeCheckbox.type = "checkbox";
    activeCheckbox.checked = this.state.active;
    activeCheckbox.dataset.control = "active";
    const activeLabelText = this.tr("active", "Active");
    activeCheckbox.setAttribute("aria-label", activeLabelText);
    activeCheckbox.addEventListener("change", () => {
      this.setActive(activeCheckbox.checked);
    });
    if (focusControl === "active") nextFocusEl = activeCheckbox;
    const activeText = document.createElement("span");
    activeText.textContent = activeLabelText;
    activeLabel.append(activeCheckbox, activeText);

    const rightControls = document.createElement("div");
    rightControls.style.cssText =
      "display:inline-flex;align-items:center;gap:8px;";

    const posReadout = document.createElement("span");
    posReadout.className = "geolibre-cesium-swipe-position";
    posReadout.style.cssText =
      "font-variant-numeric:tabular-nums;font-size:11px;color:hsl(var(--muted-foreground));";
    posReadout.textContent = `${Math.round(this.state.position)}%`;
    this.positionLabelEl = posReadout;

    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.textContent = this.tr("resetPosition", "Reset 50%");
    resetBtn.dataset.control = "reset";
    resetBtn.style.cssText =
      "padding:4px 8px;border:1px solid hsl(var(--border));border-radius:4px;" +
      "background:transparent;color:hsl(var(--foreground));font-size:11px;cursor:pointer;";
    resetBtn.addEventListener("click", () => {
      this.resetPosition();
    });
    if (focusControl === "reset") nextFocusEl = resetBtn;

    rightControls.append(posReadout, resetBtn);
    controlsRow.append(activeLabel, rightControls);
    root.appendChild(controlsRow);

    // Informational note about Cesium split capabilities.
    const note = document.createElement("p");
    note.className = "geolibre-cesium-swipe-note";
    note.style.cssText =
      "margin:0;padding:8px 10px;border-radius:6px;border:1px solid hsl(var(--border));" +
      "font-size:11px;line-height:1.45;color:hsl(var(--muted-foreground));";
    note.textContent = this.tr(
      "cesiumNote",
      "Cesium supports vertical (left/right) split for imagery and 3D Tiles layers. Vector GeoJSON layers stay full-globe."
    );
    root.appendChild(note);

    // Swipeable globe layers table (top-to-bottom order).
    const swipeableLayers = useAppStore
      .getState()
      .layers.filter(isCesiumSwipeableLayer)
      .reverse();

    const listSection = document.createElement("div");
    listSection.style.cssText =
      "display:flex;flex-direction:column;border:1px solid hsl(var(--border));border-radius:6px;overflow:hidden;";

    const header = document.createElement("div");
    header.style.cssText =
      "display:grid;grid-template-columns:1fr 44px 44px;align-items:center;gap:6px;padding:6px 10px;" +
      "border-bottom:1px solid hsl(var(--border));font-size:11px;font-weight:600;" +
      "color:hsl(var(--muted-foreground));";
    const hLayer = document.createElement("span");
    hLayer.textContent = this.tr("layerColumn", "Layer");
    const hLeft = document.createElement("span");
    hLeft.textContent = this.tr("leftColumn", "Left");
    hLeft.style.textAlign = "center";
    const hRight = document.createElement("span");
    hRight.textContent = this.tr("rightColumn", "Right");
    hRight.style.textAlign = "center";
    header.append(hLayer, hLeft, hRight);
    listSection.appendChild(header);

    if (swipeableLayers.length === 0) {
      const empty = document.createElement("div");
      empty.style.cssText =
        "padding:12px 10px;font-size:11px;color:hsl(var(--muted-foreground));text-align:center;";
      empty.textContent = this.tr(
        "emptyState",
        "No imagery or 3D Tiles layers to swipe. Add a raster, COG, WMS/WMTS, Zarr, PMTiles, image, or 3D Tiles layer to compare."
      );
      listSection.appendChild(empty);
    } else {
      const leftSet = new Set(this.state.leftLayers);
      const rightSet = new Set(this.state.rightLayers);
      for (const layer of swipeableLayers) {
        const row = document.createElement("div");
        row.dataset.layerId = layer.id;
        row.style.cssText =
          "display:grid;grid-template-columns:1fr 44px 44px;align-items:center;gap:6px;padding:7px 10px;" +
          "border-bottom:1px solid hsl(var(--border));" +
          (layer.visible === false ? "opacity:0.55;" : "");

        const nameEl = document.createElement("span");
        nameEl.title = layer.name;
        nameEl.style.cssText =
          "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;";
        nameEl.textContent =
          layer.visible === false
            ? this.tr("hiddenLayer", "{{name}} (hidden)", {
                name: layer.name,
              })
            : layer.name;

        const leftWrap = document.createElement("label");
        leftWrap.style.cssText =
          "display:flex;justify-content:center;cursor:pointer;";
        const leftBox = document.createElement("input");
        leftBox.type = "checkbox";
        leftBox.checked = leftSet.has(layer.id);
        leftBox.dataset.side = "left";
        leftBox.setAttribute(
          "aria-label",
          this.tr("showOnLeft", "Show {{name}} on left", { name: layer.name })
        );
        leftBox.addEventListener("change", () => {
          this.setLayerSideChecked(layer.id, "left", leftBox.checked);
        });
        if (focusLayerId === layer.id && focusSide === "left") {
          nextFocusEl = leftBox;
        }
        leftWrap.appendChild(leftBox);

        const rightWrap = document.createElement("label");
        rightWrap.style.cssText =
          "display:flex;justify-content:center;cursor:pointer;";
        const rightBox = document.createElement("input");
        rightBox.type = "checkbox";
        rightBox.checked = rightSet.has(layer.id);
        rightBox.dataset.side = "right";
        rightBox.setAttribute(
          "aria-label",
          this.tr("showOnRight", "Show {{name}} on right", { name: layer.name })
        );
        rightBox.addEventListener("change", () => {
          this.setLayerSideChecked(layer.id, "right", rightBox.checked);
        });
        if (focusLayerId === layer.id && focusSide === "right") {
          nextFocusEl = rightBox;
        }
        rightWrap.appendChild(rightBox);

        row.append(nameEl, leftWrap, rightWrap);
        listSection.appendChild(row);
      }
      const lastRow = listSection.lastElementChild as HTMLElement | null;
      if (lastRow) lastRow.style.borderBottom = "none";
    }

    root.appendChild(listSection);
    container.replaceChildren(root);
    nextFocusEl?.focus();
  }
}

let activeCesiumSwipe: CesiumSwipeController | null = null;

/** Whether the Cesium swipe controller is currently mounted. */
export function isCesiumSwipeActive(): boolean {
  return activeCesiumSwipe !== null;
}

/** Return the active Cesium swipe controller instance, or null. */
export function getActiveCesiumSwipeController(): CesiumSwipeController | null {
  return activeCesiumSwipe;
}

/** Activate Cesium Layer Swipe on the globe. */
export function activateCesiumSwipe(
  app: GeoLibreAppAPI,
  savedState: SwipeState | null | undefined,
  panelId: string
): boolean {
  activeCesiumSwipe?.destroy();
  activeCesiumSwipe = null;
  const controller = new CesiumSwipeController(app, panelId, savedState);
  if (!controller.mount()) return false;
  activeCesiumSwipe = controller;
  return true;
}

/** Deactivate Cesium Layer Swipe and return its final persisted state. */
export function deactivateCesiumSwipe(): SwipeState | null {
  if (!activeCesiumSwipe) return null;
  const finalState = activeCesiumSwipe.getState();
  activeCesiumSwipe.destroy();
  activeCesiumSwipe = null;
  return finalState;
}

/** Read the live Cesium swipe state, or null when inactive. */
export function getCesiumSwipeState(): SwipeState | null {
  return activeCesiumSwipe?.getState() ?? null;
}

/** Apply a normalized project swipe state to the active Cesium controller. */
export function applyCesiumSwipeState(nextState: SwipeState | null): void {
  activeCesiumSwipe?.applyState(nextState);
}

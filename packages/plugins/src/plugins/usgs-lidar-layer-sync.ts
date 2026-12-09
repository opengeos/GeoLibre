/// <reference path="../maplibre-gl-usgs-lidar.d.ts" />
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer, useAppStore } from "@geolibre/core";
import type {
  LoadedItemInfo,
  UsgsLidarControl,
  UsgsLidarLayerAdapter,
} from "maplibre-gl-usgs-lidar";

/**
 * `metadata.sourceKind` of the Layers panel rows that mirror the USGS LiDAR
 * plugin's point clouds. Deliberately not the shared control's `lidar-url`:
 * `restoreLidarLayers` re-streams every `lidar-url` row through the shared
 * control, which would draw a USGS cloud a second time.
 */
export const USGS_LIDAR_SOURCE_KIND = "usgs-lidar";

// Not `usgs-lidar-*` or `lidar-*`: those prefixes are hidden from layer lists as
// internal helper layers (see internal-layers.ts).
const LAYER_ID_PREFIX = "usgs3dep-cloud:";

/**
 * The store layer id that mirrors one loaded USGS item.
 *
 * @param itemId - The USGS item id the control keys its loaded clouds by.
 * @returns The store layer id.
 */
export function usgsLidarLayerId(itemId: string): string {
  return `${LAYER_ID_PREFIX}${itemId}`;
}

function isUsgsLidarLayer(layer: GeoLibreLayer): boolean {
  return layer.type === "lidar" && layer.metadata.sourceKind === USGS_LIDAR_SOURCE_KIND;
}

function itemIdOf(layer: GeoLibreLayer): string | null {
  const itemId = layer.metadata.usgsItemId;
  return typeof itemId === "string" ? itemId : null;
}

/**
 * Build the store row for a loaded point cloud. It is `sessionOnly`: the cloud
 * lives in the control, which is gone once the panel closes, and STAC COPC
 * links are signed and expire, so the row is never written to a project.
 * Because it is never saved, the row can carry the URL the cloud streamed from,
 * which is what lets Whitebox's in-browser runner read it as a tool input.
 *
 * @param itemId - The USGS item id.
 * @param info - The loaded point cloud.
 * @returns The store layer.
 */
export function createUsgsLidarLayer(itemId: string, info: LoadedItemInfo): GeoLibreLayer {
  const id = usgsLidarLayerId(itemId);
  const { bounds } = info;
  return {
    id,
    name: info.name || itemId,
    type: "lidar",
    source: {
      type: "lidar",
      sourceId: id,
      ...(typeof info.source === "string" && info.source ? { url: info.source } : {}),
      bounds: [bounds.minX, bounds.minY, bounds.maxX, bounds.maxY],
    },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {
      customLayerType: "lidar",
      externalNativeLayer: true,
      sessionOnly: true,
      identifiable: false,
      sourceKind: USGS_LIDAR_SOURCE_KIND,
      usgsItemId: itemId,
      pointCount: info.pointCount,
      hasClassification: info.hasClassification,
      hasIntensity: info.hasIntensity,
      hasRGB: info.hasRGB,
    },
  };
}

/** Options for {@link bindUsgsLidarLayerSync}. */
export interface UsgsLidarLayerSyncOptions {
  /**
   * Whether the active map draws a row itself (the Cesium globe decodes a
   * row's COPC/EPT URL). For such a row the control's own level-of-detail
   * streaming, which feeds a deck.gl overlay with no map to draw on, is paused
   * once the cloud has loaded instead of downloading every node a second time.
   * A row the map cannot draw (no URL, say) keeps the control streaming.
   * The panel's opacity slider, which only reaches the control's overlay, is
   * forwarded to such rows' store opacity, which the map does draw.
   */
  drawsRow?: (layer: GeoLibreLayer) => boolean;
}

let warnedMissingLidarControl = false;

/**
 * Mirror the USGS LiDAR control's loaded point clouds into the store so they
 * show in the Layers panel, and keep the two in step: loading or unloading a
 * cloud in the panel adds or removes its row, and toggling, fading, or removing
 * the row acts on the cloud.
 *
 * @param control - The mounted USGS LiDAR control.
 * @param adapter - The layer adapter built on that control.
 * @param options - See {@link UsgsLidarLayerSyncOptions}.
 * @returns A dispose function that stops syncing and removes the rows.
 */
export function bindUsgsLidarLayerSync(
  control: UsgsLidarControl,
  adapter: UsgsLidarLayerAdapter,
  options: UsgsLidarLayerSyncOptions = {},
): () => void {
  // Clouds whose control streaming is paused because their row draws them,
  // keyed by USGS item id, valued by the LidarControl point-cloud id.
  const paused = new Map<string, string>();
  /** Hand a paused cloud back to the control's own streaming. */
  const resume = (itemId: string) => {
    const pointCloudId = paused.get(itemId);
    if (pointCloudId === undefined) return;
    paused.delete(itemId);
    if (control.getState().loadedItems.has(itemId))
      control.getLidarControl()?.resumeStreaming(pointCloudId);
  };

  /** The opacity the panel's slider last set, if the control has reported one. */
  const panelOpacity = (): number | undefined => {
    const opacity = control.getState().lidarState?.opacity;
    return typeof opacity === "number" ? opacity : undefined;
  };
  let lastPanelOpacity = panelOpacity();
  /** Forward a panel opacity change to the rows the map draws. */
  const onControlState = () => {
    const opacity = panelOpacity();
    if (opacity === undefined || opacity === lastPanelOpacity) return;
    lastPanelOpacity = opacity;
    const store = useAppStore.getState();
    for (const layer of store.layers) {
      if (!isUsgsLidarLayer(layer) || layer.opacity === opacity) continue;
      if (options.drawsRow?.(layer)) store.updateLayer(layer.id, { opacity });
    }
  };
  if (options.drawsRow) control.on("statechange", onControlState);

  const addRow = (itemId: string) => {
    const info = control.getState().loadedItems.get(itemId);
    if (!info) return;
    const row = createUsgsLidarLayer(itemId, info);
    if (options.drawsRow?.(row)) {
      // A cloud loaded after the slider moved starts at the panel's opacity,
      // as it does in the control's overlay.
      row.opacity = panelOpacity() ?? row.opacity;
      if (pauseControlStreaming(control, info.id)) paused.set(itemId, info.id);
    }
    const store = useAppStore.getState();
    if (store.layers.some((layer) => layer.id === row.id)) return;
    store.addLayer(row);
  };

  const stopAdapter = adapter.onLayerChange((event, itemId) => {
    if (event === "add") {
      addRow(itemId);
      return;
    }
    paused.delete(itemId);
    const store = useAppStore.getState();
    const id = usgsLidarLayerId(itemId);
    if (store.layers.some((layer) => layer.id === id)) store.removeLayer(id);
  });
  // Clouds already loaded when the sync starts get their rows too.
  for (const itemId of control.getState().loadedItems.keys()) addRow(itemId);

  const stopStore = useAppStore.subscribe((state, previous) => {
    if (state.layers === previous.layers) return;
    const loaded = control.getState().loadedItems;
    // A row that reappears without its cloud (undoing a removal unloaded it)
    // has nothing behind it, so drop it rather than show a dead entry.
    const previousIds = new Set(previous.layers.map((layer) => layer.id));
    const orphans = state.layers.filter((layer) => {
      if (!isUsgsLidarLayer(layer) || previousIds.has(layer.id)) return false;
      const itemId = itemIdOf(layer);
      return !itemId || !loaded.has(itemId);
    });
    for (const orphan of orphans) useAppStore.getState().removeLayer(orphan.id);
    const currentById = new Map(state.layers.map((layer) => [layer.id, layer]));
    for (const layer of previous.layers) {
      if (!isUsgsLidarLayer(layer)) continue;
      const itemId = itemIdOf(layer);
      if (!itemId) continue;
      const current = currentById.get(layer.id);
      if (!current) {
        // Removed from the Layers panel (or undone): unload the cloud too. The
        // control's own unload event finds the row already gone.
        if (loaded.has(itemId)) control.unloadItem(itemId);
        // A cloud that outlives its row is no longer drawn by it, so the
        // control streams it again.
        resume(itemId);
        continue;
      }
      if (current.visible !== layer.visible) adapter.setVisibility(itemId, current.visible);
      if (current.opacity !== layer.opacity) adapter.setOpacity(itemId, current.opacity);
    }
  });

  return () => {
    if (options.drawsRow) control.off("statechange", onControlState);
    stopStore();
    stopAdapter();
    adapter.destroy();
    // The rows go but the clouds stay with the control (a renderer swap off
    // the globe disposes the sync this way), so they stream on their own again.
    for (const itemId of [...paused.keys()]) resume(itemId);
    const store = useAppStore.getState();
    for (const layer of store.layers.filter(isUsgsLidarLayer)) store.removeLayer(layer.id);
  };
}

/**
 * Stop the control's internal LidarControl streaming one cloud. A loaded cloud
 * implies an initialized LidarControl, so a missing one is unexpected; it is
 * reported once rather than per cloud, and the cloud keeps streaming.
 *
 * @param control - The mounted USGS LiDAR control.
 * @param pointCloudId - The LidarControl's id for the cloud.
 * @returns Whether the cloud's streaming was paused.
 */
function pauseControlStreaming(control: UsgsLidarControl, pointCloudId: string): boolean {
  const lidarControl = control.getLidarControl();
  if (lidarControl) return lidarControl.pauseStreaming(pointCloudId);
  if (warnedMissingLidarControl) return false;
  warnedMissingLidarControl = true;
  console.warn(
    "[maplibre-usgs-lidar] no internal LidarControl to pause; the cloud keeps streaming",
  );
  return false;
}

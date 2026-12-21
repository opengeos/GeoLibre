/**
 * Paint ownership for plugin-registered native layers.
 *
 * A plugin can register a MapLibre `CustomLayerInterface` (a WebGL layer that
 * draws itself, e.g. a Zarr renderer that reprojects chunks on the GPU) through
 * `registerExternalNativeLayer`. Such a layer has **no MapLibre paint
 * properties**, so GeoLibre's Style panel editors (raster opacity/brightness/
 * saturation/contrast/hue, or the vector paint editors) cannot reach it: every
 * `setPaintProperty` call is dropped and the control looks functional while
 * doing nothing (opengeos/GeoLibre#1445).
 *
 * The registration therefore declares `paintMode: "plugin"`, which lands in the
 * store layer as `metadata.paintMode` so the UI can hide the editors it cannot
 * apply, and may additionally supply a {@link ExternalNativePaintBridge} so the
 * generic controls GeoLibre keeps (opacity, visibility) are forwarded to the
 * custom layer's own API.
 *
 * The bridge holds live functions, so it cannot live in `metadata` (that is
 * serialized into `.geolibre.json`). It is kept in this module-level registry
 * instead, keyed by layer id, and the layer record only carries the
 * serializable `paintMode` flag.
 */
export interface ExternalNativePaintBridge {
  /**
   * Apply an opacity in [0, 1] to the plugin's layer (e.g.
   * `zarrLayer.setOpacity(value)`). When supplied, GeoLibre keeps its Opacity
   * sliders live for the layer and calls this whenever the value changes.
   */
  setOpacity?: (opacity: number) => void;
  /**
   * Apply the panel's show/hide state. MapLibre already honors `visibility` on
   * a custom layer, so this is only needed by layers that also want to release
   * resources or stop fetching while hidden.
   */
  setVisibility?: (visible: boolean) => void;
  /**
   * Re-attach or recreate the plugin's native MapLibre layer(s) when a full
   * style swap (such as a basemap change via `setStyle(..., { diff: false })`)
   * has dropped them from the map. Called by layer sync on the primary map
   * whenever a registered `nativeLayerId` is missing.
   */
  restore?: (beforeId?: string) => void;
}

/** Serializable paint-ownership marker stored in `GeoLibreLayer.metadata`. */
export type ExternalNativePaintMode = "geolibre" | "plugin";

/**
 * Whether a layer is drawn by a **custom render layer** its control created — a
 * deck.gl overlay, 3D Tiles, or Add Vector Layer's own MapLibre layers — rather
 * than by GeoLibre's layer sync. `metadata.customLayerType` is what marks one,
 * and it is the flag `syncExternalNativeLayer` branches on: for these layers the
 * sync only *moves and filters* native layers that already exist, so nothing
 * appears on the map unless the owning control (re)creates them.
 *
 * Lives here, in core, so the map's dispatch and the consumers that need to
 * reason about it — the Layer Library's "can this be re-added and rendered?"
 * gate (issue #1520) — share one definition and cannot drift.
 *
 * Distinct from {@link pluginOwnsPaint}: that asks who applies *paint* to an
 * existing layer, this asks who creates the layer at all.
 *
 * @param layer - A store layer (metadata only).
 * @returns True when only the owning control can create the layer's map output.
 */
export function controlRendersLayer(layer: { metadata: Record<string, unknown> }): boolean {
  return typeof layer.metadata.customLayerType === "string";
}

/**
 * True when the plugin that registered this layer paints it itself, so GeoLibre
 * must not offer (or apply) MapLibre paint properties for it.
 */
export function pluginOwnsPaint(layer: { metadata: Record<string, unknown> }): boolean {
  return layer.metadata.paintMode === "plugin";
}

const paintBridges = new Map<string, ExternalNativePaintBridge>();

/** Register (or replace) the paint bridge a plugin supplied for a layer. */
export function setExternalNativePaintBridge(
  layerId: string,
  bridge: ExternalNativePaintBridge | undefined,
): void {
  if (bridge && (bridge.setOpacity || bridge.setVisibility || bridge.restore)) {
    paintBridges.set(layerId, bridge);
  } else {
    paintBridges.delete(layerId);
  }
}

/** Drop a layer's paint bridge (on unregister, or when the layer is removed). */
export function clearExternalNativePaintBridge(layerId: string): void {
  paintBridges.delete(layerId);
}

/** The paint bridge for a layer, if its plugin supplied one. */
export function getExternalNativePaintBridge(
  layerId: string,
): ExternalNativePaintBridge | undefined {
  return paintBridges.get(layerId);
}

/**
 * True when a plugin-painted layer bridged `setOpacity`, so an Opacity slider
 * would actually reach the renderer. It says nothing about GeoLibre-painted
 * layers, which have no bridge: the Style and Layers panels combine it with
 * `!pluginOwnsPaint(layer)` to decide whether to show the slider at all.
 */
export function supportsBridgedOpacity(layerId: string): boolean {
  return typeof paintBridges.get(layerId)?.setOpacity === "function";
}

/**
 * True when the primary renderer draws this plugin-painted layer itself, from
 * the store record, and so applies `layer.opacity` without any plugin bridge.
 *
 * A Zarr layer is a MapLibre custom layer owned by the Zarr control on the 2D
 * map, but the ArcGIS view and the Cesium globe render it natively (an ArcGIS
 * layer's `opacity`, a Cesium `ImageryLayer.alpha`) and mount no control to
 * register a bridge. Without this the Opacity slider would be hidden there
 * although it works (opengeos/GeoLibre#2261).
 *
 * @param layer - A store layer.
 * @param renderer - The primary renderer (`useAppStore().primaryRenderer`).
 * @returns Whether an Opacity slider reaches the layer through the renderer.
 */
export function rendererAppliesOpacity(
  layer: { type: string },
  renderer: string | undefined,
): boolean {
  // @geolibre/core sits below @geolibre/map and cannot read its capabilities;
  // these are the renderers whose `nativeZarr` is set, which a test pins.
  // eslint-disable-next-line local/no-renderer-kind-checks -- see above
  return (renderer === "arcgis" || renderer === "cesium") && layer.type === "zarr";
}

/**
 * Whether `layer` is an Add Vector Layer layer GeoLibre adopted
 * (`maplibre-gl-vector-adopted`, ADOPTED_VECTOR_SOURCE_KIND in
 * @geolibre/plugins) that has no features yet. A project saves a URL- or
 * path-backed adopted layer without them, and the vector control reads them
 * again on reopen. Until then its `source.url` may name GeoParquet or
 * GeoPackage, so a renderer must wait rather than load that URL as GeoJSON.
 *
 * @param layer - A store layer.
 * @returns True while the adopted layer awaits its features.
 */
export function isAdoptedVectorAwaitingFeatures(layer: {
  metadata: Record<string, unknown>;
  geojson?: unknown;
}): boolean {
  return layer.metadata.sourceKind === "maplibre-gl-vector-adopted" && !layer.geojson;
}

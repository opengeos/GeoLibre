import type { GeoLibreLayer, GeoLibreProject } from "@geolibre/core";
import {
  createLayerSync,
  getRegisteredPMTilesArchive,
  registerPMTilesSource,
  sourceId,
  styleLayerZoomRange,
  unregisterPMTilesArchive,
  type LayerSync,
} from "@geolibre/map/headless";
import type * as maplibregl from "maplibre-gl";
import { SharedPromiseCache } from "pmtiles";
import {
  discoverArcGISVectorTileLayer,
  loadArcGISFeatureLayer,
  needsArcGISVectorTileDiscovery,
} from "./arcgis-preview";
import type { CogPreviewImage } from "./cog-preview";
import type { BoundsTuple } from "./layer-inspector";
import type { NetworkConsent } from "./network-consent";
import {
  ConsentPMTilesSource,
  decompressPreviewPMTiles,
  decompressPreviewPMTilesDirectory,
  discoverPreviewPMTilesLayer,
  needsPMTilesDiscovery,
  pmtilesArchiveKey,
  pmtilesArchiveUrl,
  previewPMTilesStyleLayerIds,
} from "./pmtiles-preview";
import type { PreviewBookmarkItem } from "./preview-controls";
import { previewI18n } from "./preview-i18n";
import { loadRemoteGeoJsonLayer } from "./remote-geojson-preview";
import {
  classifyPreviewLayer,
  normalizePreviewLayer,
  type PreviewRenderKind,
} from "./unsupported-content";

const t = previewI18n.getFixedT(null, "translation", "mcpPreview.render");
const tArcGIS = previewI18n.getFixedT(null, "translation", "mcpPreview.arcgis");

export type PreviewMapError = maplibregl.ErrorEvent & {
  sourceId?: string;
  sourceLayer?: string;
};

export interface PlannedPreviewLayer {
  layer: GeoLibreLayer;
  kind: PreviewRenderKind;
  anchorId: string;
}

/** Whether the host environment prefers reduced motion. */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Find the project layer associated with a MapLibre error event's sourceId. */
export function findErrorLayer(
  event: Pick<PreviewMapError, "sourceId">,
  layers: readonly GeoLibreLayer[],
  discoveredLayers?: ReadonlyMap<string, GeoLibreLayer>,
): GeoLibreLayer | undefined {
  const sourceIdValue = event.sourceId;
  if (!sourceIdValue) return undefined;
  return layers.find((base) => {
    const candidate = discoveredLayers?.get(base.id) ?? base;
    return (
      sourceId(candidate.id) === sourceIdValue ||
      candidate.id === sourceIdValue ||
      `${candidate.id}-cog-preview` === sourceIdValue ||
      (typeof candidate.metadata.sourceId === "string" &&
        candidate.metadata.sourceId === sourceIdValue) ||
      (Array.isArray(candidate.metadata.sourceIds) &&
        candidate.metadata.sourceIds.includes(sourceIdValue))
    );
  });
}

/** Human-readable error source label for status reporting. */
export function formatErrorSource(
  event: Pick<PreviewMapError, "sourceId" | "sourceLayer">,
  layers: readonly GeoLibreLayer[],
  discoveredLayers?: ReadonlyMap<string, GeoLibreLayer>,
): string {
  const sourceIdValue = event.sourceId;
  if (!sourceIdValue) return "map style";
  const layer = findErrorLayer(event, layers, discoveredLayers);
  return layer
    ? `${layer.name} (${sourceIdValue}${event.sourceLayer ? ` · ${event.sourceLayer}` : ""})`
    : event.sourceLayer
      ? `${sourceIdValue} (${event.sourceLayer})`
      : sourceIdValue;
}

/** Strip URL paths and query parameter values from error text before displaying it. */
export function safeErrorMessage(message: string): string {
  return message
    .replace(/https?:\/\/[^\s"'<>]+/gi, (value) => {
      try {
        return new URL(value).origin;
      } catch {
        return "[remote URL]";
      }
    })
    .replace(/([?&](?:[^=\s&]+)=)[^\s&]+/g, "$1[redacted]");
}

/** Plan all preview-renderable layers bottom-to-top with reserved stack anchors. */
export function planPreviewLayers(layers: readonly GeoLibreLayer[]): {
  plannedLayers: PlannedPreviewLayer[];
  plannedById: Map<string, PlannedPreviewLayer>;
  visibilityById: Map<string, boolean>;
} {
  const plannedLayers: PlannedPreviewLayer[] = [];
  const plannedById = new Map<string, PlannedPreviewLayer>();
  const visibilityById = new Map<string, boolean>();

  for (const layer of layers) {
    visibilityById.set(layer.id, layer.visible);
    const { kind } = classifyPreviewLayer(layer);
    if (!kind) continue;
    const planned: PlannedPreviewLayer = {
      layer: normalizePreviewLayer(layer, kind),
      kind,
      anchorId: `${layer.id}-preview-anchor`,
    };
    plannedLayers.push(planned);
    plannedById.set(layer.id, planned);
  }

  return { plannedLayers, plannedById, visibilityById };
}

/** Encode RGBA pixel data as PNG bytes for MapLibre's image source. */
export async function encodeRgbaPng(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<ArrayBuffer> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error(t("canvasFailed"));
  context.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error(t("encodeFailed"));
  return blob.arrayBuffer();
}

/** Fit the map camera to a layer's geographic bounds, respecting reduced motion. */
export function fitMapToBounds(
  map: {
    getZoom(): number;
    easeTo(options: maplibregl.EaseToOptions): unknown;
    fitBounds(bounds: maplibregl.LngLatBoundsLike, options?: maplibregl.FitBoundsOptions): unknown;
  },
  bounds: BoundsTuple,
): void {
  const duration = prefersReducedMotion() ? 0 : 450;
  const [west, south, east, north] = bounds;
  if (west === east && south === north) {
    map.easeTo({ center: [west, south], zoom: Math.max(map.getZoom(), 12), duration });
    return;
  }
  map.fitBounds(
    [
      [west, south],
      [east, north],
    ],
    { padding: 36, maxZoom: 15, duration },
  );
}

/** Reset the map camera back to the project's saved `mapView`. */
export function resetMapCamera(
  map: { easeTo(options: maplibregl.EaseToOptions): unknown },
  mapView: GeoLibreProject["mapView"],
): void {
  map.easeTo({
    center: mapView.center,
    zoom: mapView.zoom,
    bearing: mapView.bearing ?? 0,
    pitch: mapView.pitch ?? 0,
    duration: prefersReducedMotion() ? 0 : 450,
  });
}

/** Smoothly move the map camera to a saved bookmark view, respecting reduced motion. */
export function flyToBookmarkCamera(
  map: { easeTo(options: maplibregl.EaseToOptions): unknown },
  bookmark: Pick<PreviewBookmarkItem, "lng" | "lat" | "zoom" | "bearing" | "pitch">,
): void {
  map.easeTo({
    center: [bookmark.lng, bookmark.lat],
    zoom: bookmark.zoom,
    bearing: bookmark.bearing,
    pitch: bookmark.pitch,
    duration: prefersReducedMotion() ? 0 : 450,
  });
}

/** Sync one layer through its dedicated LayerSync and position it below its anchor. */
export function syncAnchoredLayer(
  map: maplibregl.Map,
  layerSyncs: Map<string, LayerSync>,
  layer: GeoLibreLayer,
  visible: boolean,
  anchorId: string,
  extraLayerIds: readonly string[] = [],
): void {
  let sync = layerSyncs.get(layer.id);
  if (!sync) {
    sync = createLayerSync(map);
    layerSyncs.set(layer.id, sync);
  }
  const beforeOrder = new Set(map.getLayersOrder());
  sync.sync([{ ...layer, visible }]);
  for (const id of extraLayerIds) {
    if (map.getLayer(id) && map.getLayer(anchorId)) map.moveLayer(id, anchorId);
  }
  moveNewLayersBeforeAnchor(map, beforeOrder, anchorId);
}

/** Move any newly added MapLibre layers immediately below their reserved anchor. */
export function moveNewLayersBeforeAnchor(
  map: Pick<maplibregl.Map, "getLayer" | "getLayersOrder" | "moveLayer">,
  beforeOrder: ReadonlySet<string>,
  anchorId: string,
): void {
  if (!map.getLayer(anchorId)) return;
  for (const id of map.getLayersOrder()) {
    if (!beforeOrder.has(id) && id !== anchorId && map.getLayer(id)) {
      map.moveLayer(id, anchorId);
    }
  }
}

/** Register one remote PMTiles archive through preview network consent if not yet live. */
export function registerConsentPMTiles(
  layer: GeoLibreLayer,
  pmtilesKeys: Set<string>,
  fetchRange: NetworkConsent["fetchRange"],
  signal: AbortSignal,
): void {
  const key = pmtilesArchiveKey(layer);
  const url = pmtilesArchiveUrl(layer);
  if (!key || !url) return;
  if (pmtilesKeys.has(key) && getRegisteredPMTilesArchive(key)) return;
  registerPMTilesSource(new ConsentPMTilesSource(key, url, fetchRange, signal), {
    decompress: (buffer, compression) => decompressPreviewPMTiles(buffer, compression, signal),
    cache: new SharedPromiseCache(16, undefined, (buffer, compression) =>
      decompressPreviewPMTilesDirectory(buffer, compression, signal),
    ),
  });
  pmtilesKeys.add(key);
}

/**
 * Reconcile or evict a failed PMTiles archive registration before retry.
 * Drops stale keys if disposal already removed the archive from the registry,
 * and unregisters unused live archives so retry creates a fresh SharedPromiseCache.
 */
export function resetFailedPMTilesArchive(
  layer: GeoLibreLayer,
  plannedLayers: readonly PlannedPreviewLayer[],
  mountedLayers: ReadonlySet<string>,
  pmtilesKeys: Set<string>,
): boolean {
  const key = pmtilesArchiveKey(layer);
  if (!key || !pmtilesKeys.has(key)) return false;
  if (!getRegisteredPMTilesArchive(key)) {
    pmtilesKeys.delete(key);
    return true;
  }
  const stillMounted = plannedLayers.some(
    (other) =>
      other.kind === "pmtiles" &&
      mountedLayers.has(other.layer.id) &&
      pmtilesArchiveKey(other.layer) === key,
  );
  if (stillMounted) return false;
  unregisterPMTilesArchive(key);
  pmtilesKeys.delete(key);
  return true;
}

/** Add or replace one decoded COG raster image layer below its reserved anchor. */
export function attachCogPreviewLayer(
  map: maplibregl.Map,
  layer: GeoLibreLayer,
  url: string,
  corners: CogPreviewImage["corners"],
  visible: boolean,
  anchorId: string,
): void {
  const id = `${layer.id}-cog-preview`;
  if (map.getLayer(id)) map.removeLayer(id);
  if (map.getSource(id)) map.removeSource(id);
  map.addSource(id, { type: "image", url, coordinates: corners });
  map.addLayer(
    {
      id,
      type: "raster",
      source: id,
      ...styleLayerZoomRange(layer.style),
      layout: { visibility: visible ? "visible" : "none" },
      paint: { "raster-opacity": layer.opacity, "raster-fade-duration": 0 },
    },
    map.getLayer(anchorId) ? anchorId : undefined,
  );
}

/** Whether a planned layer requires an async discovery or fetch step before syncing. */
export function needsAsyncLayerDiscovery(
  planned: PlannedPreviewLayer,
  discoveredLayers: ReadonlyMap<string, GeoLibreLayer>,
): boolean {
  if (discoveredLayers.has(planned.layer.id)) return false;
  if (planned.kind === "pmtiles") return needsPMTilesDiscovery(planned.layer);
  if (planned.kind === "remote-geojson" || planned.kind === "arcgis-feature") return true;
  if (planned.kind === "arcgis-vector-tile") {
    return needsArcGISVectorTileDiscovery(planned.layer);
  }
  return false;
}

/** Resolve one async preview layer (PMTiles discovery, remote GeoJSON, or ArcGIS REST). */
export async function resolveAsyncPreviewLayer(
  planned: PlannedPreviewLayer,
  deps: {
    fetchJson: NetworkConsent["fetchJson"];
    signal: AbortSignal;
  },
): Promise<{ resolved: GeoLibreLayer; extraLayerIds?: string[]; notice?: string }> {
  const { layer, kind } = planned;
  if (kind === "pmtiles") {
    const key = pmtilesArchiveKey(layer);
    const archive = key ? getRegisteredPMTilesArchive(key) : undefined;
    if (!archive) throw new Error(previewI18n.t("mcpPreview.pmtiles.archiveUnavailable"));
    const resolved = await discoverPreviewPMTilesLayer(layer, archive, deps.signal);
    return { resolved, extraLayerIds: previewPMTilesStyleLayerIds(resolved) };
  }
  if (kind === "remote-geojson") {
    return { resolved: await loadRemoteGeoJsonLayer(layer, deps.fetchJson, deps.signal) };
  }
  if (kind === "arcgis-feature") {
    const result = await loadArcGISFeatureLayer(layer, deps.fetchJson, deps.signal);
    return {
      resolved: result.layer,
      notice: result.truncated
        ? tArcGIS("truncatedFeatures", { name: layer.name, count: result.featureCount })
        : undefined,
    };
  }
  if (kind === "arcgis-vector-tile") {
    return { resolved: await discoverArcGISVectorTileLayer(layer, deps.fetchJson, deps.signal) };
  }
  return { resolved: layer };
}

/** Apply a bookmark's saved visibleLayerIds client-side without mutating the project. */
export function applyBookmarkLayerVisibility(
  plannedLayers: readonly PlannedPreviewLayer[],
  visibilityById: ReadonlyMap<string, boolean>,
  visibleLayerIds: readonly string[] | undefined,
  setLayerVisible: (layerId: string, visible: boolean) => boolean,
): void {
  if (!visibleLayerIds) return;
  const wanted = new Set(visibleLayerIds);
  for (const planned of plannedLayers) {
    const shouldShow = wanted.has(planned.layer.id);
    if ((visibilityById.get(planned.layer.id) === true) !== shouldShow) {
      setLayerVisible(planned.layer.id, shouldShow);
    }
  }
}

/** Drop identified items from a newly hidden layer, returning null when none remain. */
export function filterIdentifyItemsAfterHide<T extends { layer: { id: string } }>(
  items: readonly T[],
  hiddenLayerId: string,
): T[] | null {
  if (!items.some((item) => item.layer.id === hiddenLayerId)) return null;
  return items.filter((item) => item.layer.id !== hiddenLayerId);
}

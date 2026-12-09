import type { GeoLibreLayer, GeoLibreProject, LayerGroup } from "@geolibre/core";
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
import { loadCogPreview, type CogPreviewImage } from "./cog-preview";
import { boundsFromCorners, getPreviewLayerBounds, type BoundsTuple } from "./layer-inspector";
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
import { normalizeCameraState, type PreviewCameraState } from "./authoring-bridge";
import {
  applyLayerStyleDraftToLayer,
  type LayerStyleDraft,
  type LayerStyleEditMode,
} from "./style-editor";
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
  /** Exact saved baseline layer (unrounded style/opacity), updated only on persisted style commit. */
  savedLayer?: GeoLibreLayer;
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
export function planPreviewLayers(
  layers: readonly GeoLibreLayer[],
  rawLayers?: readonly GeoLibreLayer[],
): {
  plannedLayers: PlannedPreviewLayer[];
  plannedById: Map<string, PlannedPreviewLayer>;
  visibilityById: Map<string, boolean>;
} {
  const plannedLayers: PlannedPreviewLayer[] = [];
  const plannedById = new Map<string, PlannedPreviewLayer>();
  const visibilityById = new Map<string, boolean>();
  const rawById = rawLayers ? new Map(rawLayers.map((layer) => [layer.id, layer])) : null;

  for (const layer of layers) {
    visibilityById.set(layer.id, layer.visible);
    const { kind } = classifyPreviewLayer(layer);
    if (!kind) continue;
    const normalized = normalizePreviewLayer(layer, kind);
    const raw = rawById?.get(layer.id);
    const savedLayer = raw ? { ...normalized, opacity: raw.opacity } : normalized;
    const planned: PlannedPreviewLayer = {
      layer: normalized,
      savedLayer,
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

/** Read the current normalized camera state from a MapLibre map instance. */
export function readMapCamera(
  map: Pick<maplibregl.Map, "getCenter" | "getZoom" | "getBearing" | "getPitch">,
): PreviewCameraState {
  const center = map.getCenter();
  return normalizeCameraState({
    center: [center.lng, center.lat],
    zoom: map.getZoom(),
    bearing: map.getBearing(),
    pitch: map.getPitch(),
  });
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

/** Apply a single layer visibility toggle onto a ready MapLibre preview map. */
export function updateLayerVisibilityOnMap(params: {
  map: maplibregl.Map;
  planned: PlannedPreviewLayer;
  visible: boolean;
  mountedLayers: ReadonlySet<string>;
  discoveredLayers: ReadonlyMap<string, GeoLibreLayer>;
  layerSyncs: Map<string, LayerSync>;
  mountLayer(planned: PlannedPreviewLayer): void;
}): void {
  const { map, planned, visible, mountedLayers, discoveredLayers, layerSyncs, mountLayer } = params;
  const layerId = planned.layer.id;
  if (planned.kind === "cog") {
    const cogLayerId = `${layerId}-cog-preview`;
    if (map.getLayer(cogLayerId)) {
      map.setLayoutProperty(cogLayerId, "visibility", visible ? "visible" : "none");
    } else if (visible) {
      mountLayer(planned);
    }
  } else if (mountedLayers.has(layerId)) {
    const target = discoveredLayers.get(layerId) ?? planned.layer;
    syncAnchoredLayer(map, layerSyncs, target, visible, planned.anchorId);
  } else if (visible) {
    mountLayer(planned);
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

/** Multiply parent group opacity factors for a layer (returns 1 when ungrouped). */
export function computeGroupOpacityMultiplier(
  layer: Pick<GeoLibreLayer, "groupId">,
  groups: readonly LayerGroup[] | undefined,
): number {
  if (!layer.groupId || !groups || groups.length === 0) return 1;
  const byId = new Map(groups.map((group) => [group.id, group] as const));
  const visited = new Set<string>();
  let multiplier = 1;
  let currentId: string | undefined = layer.groupId;
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const group = byId.get(currentId);
    if (!group) break;
    if (typeof group.opacity === "number" && Number.isFinite(group.opacity)) {
      multiplier *= Math.max(0, Math.min(1, group.opacity));
    }
    currentId = group.parentId;
  }
  return multiplier;
}

/** Apply a local style draft to one planned layer on the live preview map without saving. */
export function applyPreviewStyleToMap(params: {
  map: maplibregl.Map;
  planned: PlannedPreviewLayer;
  discoveredLayers: Map<string, GeoLibreLayer>;
  layerSyncs: Map<string, LayerSync>;
  mountedLayers: ReadonlySet<string>;
  visible: boolean;
  styleReady: boolean;
  draft: LayerStyleDraft;
  baseline?: LayerStyleDraft;
  mode: Exclude<LayerStyleEditMode, null>;
  groupOpacityMultiplier: number;
}): boolean {
  const { map, planned, discoveredLayers, layerSyncs, mountedLayers, visible, styleReady } = params;
  // Always apply changed draft fields over the exact saved baseline layer so untouched
  // fields never lose precision to slider step rounding, and Reset restores exact values.
  const basePlanned = planned.savedLayer ?? planned.layer;
  const updatedPlanned = applyLayerStyleDraftToLayer(
    basePlanned,
    params.draft,
    params.mode,
    params.groupOpacityMultiplier,
    params.baseline,
  );
  planned.layer = updatedPlanned;

  const discovered = discoveredLayers.get(planned.layer.id);
  const target = discovered
    ? {
        ...discovered,
        opacity: updatedPlanned.opacity,
        style: { ...discovered.style, ...updatedPlanned.style },
      }
    : updatedPlanned;
  if (discovered) discoveredLayers.set(planned.layer.id, target);

  if (!styleReady || !mountedLayers.has(planned.layer.id)) return true;

  if (planned.kind === "cog") {
    const cogLayerId = `${planned.layer.id}-cog-preview`;
    if (map.getLayer(cogLayerId)) {
      map.setPaintProperty(cogLayerId, "raster-opacity", target.opacity);
    }
    return true;
  }

  syncAnchoredLayer(map, layerSyncs, target, visible, planned.anchorId);
  return true;
}

/** Load and mount one downsampled COG preview image with abort and style-generation guards. */
export async function runAsyncCogLoad(deps: {
  planned: PlannedPreviewLayer;
  styleGen: number;
  getStyleGen(): number;
  signal: AbortSignal;
  fetchRange: NetworkConsent["fetchRange"];
  map: maplibregl.Map;
  cogProtocol: string;
  nextCogSeq(): number;
  cogImages: Map<string, ArrayBuffer>;
  ownCogUrls: Set<string>;
  cogUrlByLayer: Map<string, string>;
  visibilityById: ReadonlyMap<string, boolean>;
  discoveredBounds: Map<string, BoundsTuple>;
  mountedLayers: Set<string>;
  failedLayerIds: Set<string>;
  onNotice?(message: string): void;
  onStateChange?(): void;
  onError(source: string, message: string): void;
}): Promise<void> {
  const { planned, styleGen, signal, map } = deps;
  const { anchorId } = planned;
  const layerId = planned.layer.id;
  const stale = (): boolean => signal.aborted || styleGen !== deps.getStyleGen();
  try {
    const image = await loadCogPreview(planned.layer, deps.fetchRange, signal);
    if (stale()) return;
    if (image.unknownColormap) {
      deps.onNotice?.(
        t("unknownColormap", { name: planned.layer.name, colormap: image.unknownColormap }),
      );
    }
    const bounds = boundsFromCorners(image.corners);
    if (bounds) {
      deps.discoveredBounds.set(layerId, bounds);
      deps.onStateChange?.();
    }
    const png = await encodeRgbaPng(image.rgba, image.width, image.height);
    if (stale()) return;
    const url = `${deps.cogProtocol}://${deps.nextCogSeq()}`;
    const previousUrl = deps.cogUrlByLayer.get(layerId);
    deps.cogImages.set(url, png);
    deps.ownCogUrls.add(url);
    // Read the live planned.layer right before mount so opacity edits made during load apply.
    attachCogPreviewLayer(
      map,
      planned.layer,
      url,
      image.corners,
      deps.visibilityById.get(layerId) !== false,
      anchorId,
    );
    if (previousUrl) {
      deps.cogImages.delete(previousUrl);
      deps.ownCogUrls.delete(previousUrl);
    }
    deps.cogUrlByLayer.set(layerId, url);
    deps.mountedLayers.add(layerId);
    deps.onStateChange?.();
  } catch (error) {
    if (stale()) return;
    deps.failedLayerIds.add(layerId);
    deps.onError(
      planned.layer.name,
      safeErrorMessage(error instanceof Error ? error.message : String(error)),
    );
  }
}

/** Resolve and mount one async discovered preview layer with abort and generation guards. */
export async function runAsyncLayerDiscovery(deps: {
  planned: PlannedPreviewLayer;
  styleGen: number;
  getStyleGen(): number;
  signal: AbortSignal;
  fetchJson: NetworkConsent["fetchJson"];
  map: maplibregl.Map;
  layerSyncs: Map<string, LayerSync>;
  visibilityById: ReadonlyMap<string, boolean>;
  discoveredLayers: Map<string, GeoLibreLayer>;
  discoveredBounds: Map<string, BoundsTuple>;
  mountedLayers: Set<string>;
  failedLayerIds: Set<string>;
  onNotice?(message: string): void;
  onStateChange?(): void;
  onError(source: string, message: string): void;
}): Promise<void> {
  const { planned, styleGen, signal, map } = deps;
  const { anchorId } = planned;
  const layerId = planned.layer.id;
  const stale = (): boolean => signal.aborted || styleGen !== deps.getStyleGen();
  try {
    signal.throwIfAborted();
    const { resolved, extraLayerIds, notice } = await resolveAsyncPreviewLayer(planned, {
      fetchJson: deps.fetchJson,
      signal,
    });
    if (stale()) return;
    if (notice) deps.onNotice?.(notice);
    // Preserve any live opacity/style edits made on planned.layer while async discovery ran.
    const mergedResolved: GeoLibreLayer = {
      ...resolved,
      opacity: planned.layer.opacity,
      style: { ...resolved.style, ...planned.layer.style },
    };
    const isVisible = deps.visibilityById.get(layerId) !== false;
    syncAnchoredLayer(map, deps.layerSyncs, mergedResolved, isVisible, anchorId, extraLayerIds);
    deps.discoveredLayers.set(layerId, mergedResolved);
    deps.mountedLayers.add(layerId);
    const bounds = getPreviewLayerBounds(mergedResolved);
    if (bounds) deps.discoveredBounds.set(layerId, bounds);
    deps.onStateChange?.();
  } catch (error) {
    if (stale()) return;
    deps.failedLayerIds.add(layerId);
    deps.onError(
      planned.layer.name,
      safeErrorMessage(error instanceof Error ? error.message : String(error)),
    );
  }
}

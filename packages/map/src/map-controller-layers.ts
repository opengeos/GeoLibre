// MapController layer: layer sync, basemap visibility/opacity and story opacity.
// The MapController layer chain is documented in map-controller.ts.

import {
  geoArrowToFeatureCollection,
  getActiveEllipsoid,
  isTransparentBasemapOverlay,
  localizeBasemapTextField,
  mapZoomStepOutputs,
  materializeLayerGeoJson,
  resolveLayerGeoArrow,
  styleValue,
  type GeoLibreLayer,
} from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import * as maplibregl from "maplibre-gl";
import {
  generatorArrowLayerId,
  generatorCircleLayerId,
  generatorFillLayerId,
  generatorLineLayerId,
  invertedFillLayerId,
  lineDecorationLayerId,
} from "./geojson-loader";
import {
  externalSourceIdsFor,
  hasPendingExternalNativeFilters,
  hasLineGapLabels,
  hasZoomDependentClusterFilter,
  removeLayerFromMap,
  styleValuesEqual,
  syncLayer,
} from "./layer-sync";
import { BufferResync } from "./derived-geometry";
import { MIN_LAYER_ZOOM } from "./layer-sync-common";
import { isExternalNativeLayer } from "./layer-sync-external";
import { isVectorControlLayer } from "./layer-sync-external-paint";
import {
  isBasemapControlRasterLayer,
  isWaybackExternalRasterLayer,
} from "./layer-sync-external-tiles";
import { blendModeSignature, isBlending, syncLayerBlendModes } from "./layer-blend-modes";
import { pmtilesLineDecorationLayerIds } from "./pmtiles-layer";
import { getDynamicPaintProperty, setDynamicPaintProperty } from "./dynamic-style-property";
import {
  buildGeoArrowDeckLayerDescriptor,
  buildGeoArrowDeckOptionsFromLayer,
  canRenderLayerWithGeoArrowDeck,
  getGeoArrowDeckOverlayHost,
  onGeoArrowDeckOverlayHostChange,
  releaseSharedGeoArrowDeckLayers,
  syncSharedGeoArrowDeckLayers,
  type GeoArrowDeckLayerDescriptor,
  type GeoArrowDeckOverlayHost,
} from "./geoarrow-deck-layer";
import { STORY_OPACITY_PAINT_PROPERTIES } from "./map-engine";
import { MapControllerStyle } from "./map-controller-style";
import { removeUnusedValueArrowImages } from "./value-arrows";

const OPACITY_PAINT_PROPERTIES = STORY_OPACITY_PAINT_PROPERTIES;

/**
 * Style layer types MapLibre draws live rather than into a raster stack, so
 * an opaque raster above them can fail to cover them. Fill-extrusions write
 * depth that clips later 3D layers (#3874). With terrain on, symbols, circles
 * and heatmaps are not draped onto the terrain, and at high zoom they render
 * through the raster draped above them (#781, maplibre/maplibre-gl-js#7828).
 * Hiding them while an opaque raster covers them matches what 2D shows.
 * Hidden labels also drop out of symbol collision, so a label the raster
 * covers no longer suppresses a visible label from a layer above it.
 */
const OCCLUDABLE_BASEMAP_LAYER_TYPES: ReadonlySet<string> = new Set([
  "fill-extrusion",
  "symbol",
  "circle",
  "heatmap",
]);

/**
 * Whether a store layer is the kind of raster that can cover the vector
 * basemap: a Basemaps-panel raster or Esri Wayback imagery. Opacity,
 * visibility, overlays and blend modes are checked separately.
 */
function isBasemapOccluderCandidate(layer: GeoLibreLayer): boolean {
  return isBasemapControlRasterLayer(layer) || isWaybackExternalRasterLayer(layer);
}

type BasemapOcclusionZoomRange = {
  minzoom: number | undefined;
  maxzoom: number | undefined;
  active: boolean;
};

function isZoomInRange(
  zoom: number,
  minzoom: number | undefined,
  maxzoom: number | undefined,
): boolean {
  return (minzoom === undefined || zoom >= minzoom) && (maxzoom === undefined || zoom < maxzoom);
}

/** Whether a paint expression reads `["zoom"]` anywhere inside it. */
function expressionReadsZoom(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  if (value[0] === "zoom" && value.length === 1) return true;
  return value.some(expressionReadsZoom);
}

/**
 * Rescale the opacity paint value the layer sync wrote for a layer's own
 * opacity so it shows a story chapter's opacity in its place.
 *
 * A chapter's opacity stands in for the layer opacity (the Layers panel
 * slider), not for the paint property: the sync writes each opacity paint as
 * the style's own value times the layer opacity (`fillOpacity` x opacity for a
 * fill), so a chapter at 1 must draw a fill styled at 0.45 at 0.45, not solid.
 * The base is therefore scaled by `storyOpacity / layerOpacity`.
 *
 * @param base The paint value the layer sync last wrote.
 * @param layerOpacity The store layer's own opacity.
 * @param storyOpacity The chapter's opacity, already clamped to 0-1.
 * @returns The value to write, or `undefined` when the base cannot be rescaled
 *   (unset, a layer opacity of 0 that erased the style's value, or a zoom
 *   expression other than a top-level zoom `step`, since MapLibre only
 *   accepts zoom as the input of a top-level step or interpolate).
 */
export function storyScaledPaintValue(
  base: unknown,
  layerOpacity: number,
  storyOpacity: number,
): unknown {
  if (!Number.isFinite(layerOpacity) || layerOpacity <= 0) return undefined;
  const ratio = storyOpacity / layerOpacity;
  const scale = (value: unknown): unknown => {
    if (typeof value === "number" && Number.isFinite(value)) {
      return Math.min(1, Math.max(0, value * ratio));
    }
    if (Array.isArray(value) && !expressionReadsZoom(value)) {
      return ratio === 1 ? value : ["min", 1, ["*", value, ratio]];
    }
    return undefined;
  };
  if (!Array.isArray(base) || !expressionReadsZoom(base)) return scale(base);
  // A rule's scale range compiles to a top-level `["step", ["zoom"], ...]`
  // (see `scaleByOpacity` in style-mapper.ts); scale its outputs in place.
  if (base[0] !== "step" || !Array.isArray(base[1]) || base[1][0] !== "zoom") return undefined;
  let scalable = true;
  const stepped = mapZoomStepOutputs(base, (output) => {
    const value = scale(output);
    if (value === undefined) scalable = false;
    return value;
  });
  return scalable ? stepped : undefined;
}

/**
 * The paint value a story fade writes for one property of one style layer
 * when the synced value cannot be rescaled (see {@link storyScaledPaintValue}).
 *
 * Fades write absolute opacities, but the geometry generator's fill/circle
 * opacity is the product of the layer opacity and the style's own
 * `geometryGeneratorOpacity` (see `applyGeometryGeneratorLayers`), so a fade
 * back to 1 must not promote a translucent buffer to solid.
 */
function storyPaintOpacity(
  layer: GeoLibreLayer,
  nativeId: string,
  prop: string,
  opacity: number,
): number {
  const isGeneratorFill =
    (nativeId === generatorFillLayerId(layer.id) && prop === "fill-opacity") ||
    (nativeId === generatorCircleLayerId(layer.id) && prop === "circle-opacity");
  if (!isGeneratorFill) return opacity;
  const generatorOpacity = styleValue(layer.style, "geometryGeneratorOpacity");
  return opacity * Math.min(1, Math.max(0, generatorOpacity));
}

/**
 * MapController layer: reconciling store layers onto the map, basemap
 * visibility and opacity, and story-map layer opacity.
 */
export class MapControllerLayers extends MapControllerStyle {
  /** Presentation overrides survive ordinary layer syncs without changing project data. */
  protected readonly storyOpacities = new Map<string, number>();

  /**
   * Per style layer and paint property: the value the layer sync wrote (the
   * base a story fade rescales) and the value the fade wrote over it. A
   * current value that no longer matches `written` means a sync has rewritten
   * the base since, so it is captured afresh.
   */
  private readonly storyPaintBases = new Map<string, { base: unknown; written: unknown }>();

  /** This pane's last blend-mode fingerprint; see `blendModeSignature`. */
  private blendSignature = "";

  private clusterZoomHandler: (() => void) | null = null;

  private basemapOcclusionZoomHandler: (() => void) | null = null;

  private basemapOcclusionZoomRanges: BasemapOcclusionZoomRange[] = [];

  private pendingNativeFilterHandler: (() => void) | null = null;

  protected readonly bufferResync = new BufferResync(() => {
    this.resetLayerSyncCache();
    this.syncLayers(this.syncedLayers);
  });

  private terrainHandler: (() => void) | null = null;

  /**
   * Layers bound for the GeoArrow deck.gl overlay that MapLibre draws instead
   * while 3D terrain is on. Empty while it is off.
   */
  private readonly terrainNativeLayerIds = new Set<string>();

  private geoArrowDeckPublished = true;

  private customHostHasLayers = false;

  private geoArrowHostChangeDispose: (() => void) | null = null;

  private readonly geoArrowStoryFadeFrames = new Map<string, number>();

  private readonly geoArrowLiveStoryOpacities = new Map<string, number>();

  private ensureGeoArrowHostListener(): void {
    if (this.geoArrowHostChangeDispose) return;
    this.geoArrowHostChangeDispose = onGeoArrowDeckOverlayHostChange(() => {
      if (this.geoArrowDeckHost) return;
      this.geoArrowDeckPublished = false;
      this.resetLayerSyncCache();
      if (this.isStyleReady() && this.map) {
        this.syncLayers(this.syncedLayers);
      }
    });
  }

  protected cancelGeoArrowStoryFades(layerId?: string): void {
    const cancelFrame =
      typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : undefined;
    if (layerId !== undefined) {
      const frame = this.geoArrowStoryFadeFrames.get(layerId);
      if (frame !== undefined) {
        cancelFrame?.(frame);
        this.geoArrowStoryFadeFrames.delete(layerId);
      }
      this.geoArrowLiveStoryOpacities.delete(layerId);
      return;
    }
    for (const frame of this.geoArrowStoryFadeFrames.values()) {
      cancelFrame?.(frame);
    }
    this.geoArrowStoryFadeFrames.clear();
    this.geoArrowLiveStoryOpacities.clear();
  }

  /**
   * Attach (or clear with `null`) a per-controller GeoArrow deck.gl overlay host.
   * When unset, falls back to the process-wide host registered by the shared
   * deck.gl overlay bridge (`setGeoArrowDeckOverlayHost`).
   */
  setGeoArrowDeckHost(host: GeoArrowDeckOverlayHost | null): void {
    if (
      this.geoArrowDeckHost &&
      this.geoArrowDeckHost !== host &&
      (this.customHostHasLayers || this.geoArrowDeckDescriptors.length > 0)
    ) {
      this.geoArrowDeckHost.syncGeoArrowLayers([]);
      this.customHostHasLayers = false;
    } else if (!this.geoArrowDeckHost && host) {
      releaseSharedGeoArrowDeckLayers(this);
    }
    this.geoArrowDeckHost = host;
    this.geoArrowDeckPublished = false;
    this.resetLayerSyncCache();
    if (this.isStyleReady() && this.map) {
      this.syncLayers(this.syncedLayers);
    }
  }

  protected publishGeoArrowDeckDescriptors(
    descriptors: readonly GeoArrowDeckLayerDescriptor[],
  ): void {
    this.geoArrowDeckPublished = false;
    if (this.geoArrowDeckHost) {
      if (descriptors.length > 0) {
        this.customHostHasLayers = true;
        this.geoArrowDeckHost.syncGeoArrowLayers(descriptors);
      } else {
        this.geoArrowDeckHost.syncGeoArrowLayers([]);
        this.customHostHasLayers = false;
      }
    } else {
      syncSharedGeoArrowDeckLayers(this, descriptors);
    }
    this.geoArrowDeckPublished = true;
  }

  protected clearGeoArrowDeckDescriptors(): void {
    this.cancelGeoArrowStoryFades();
    this.geoArrowHostChangeDispose?.();
    this.geoArrowHostChangeDispose = null;
    try {
      if (this.geoArrowDeckHost) {
        if (this.customHostHasLayers || this.geoArrowDeckDescriptors.length > 0) {
          this.geoArrowDeckHost.syncGeoArrowLayers([]);
          this.customHostHasLayers = false;
        }
      } else {
        releaseSharedGeoArrowDeckLayers(this);
      }
    } finally {
      this.geoArrowDeckDescriptors = [];
      this.geoArrowDeckLayerIds.clear();
      this.geoArrowFilterMasks.clear();
      this.geoArrowDeckPublished = true;
    }
  }

  /**
   * Apply or clear a per-feature visibility mask (`Uint8Array`, `1` visible /
   * `0` filtered out) on a binary GeoArrow layer without rematerializing GeoJSON.
   */
  setGeoArrowFilterMask(layerId: string, mask: Uint8Array | null): void {
    if (mask) {
      // Snapshot the mask bytes so callers mutating and resubmitting the same
      // typed array always produce a distinct reference and rebuild colors.
      this.geoArrowFilterMasks.set(layerId, mask.slice());
    } else {
      this.geoArrowFilterMasks.delete(layerId);
    }
    if (this.isStyleReady() && this.map) {
      this.syncLayers(this.syncedLayers);
    }
  }

  /** Return the currently published binary GeoArrow deck.gl layer descriptors. */
  getGeoArrowDeckDescriptors(): readonly GeoArrowDeckLayerDescriptor[] {
    return this.geoArrowDeckDescriptors;
  }

  /** True when `layerId` is currently rendered through the binary GeoArrow deck.gl host. */
  isGeoArrowDeckLayer(layerId: string): boolean {
    return this.geoArrowDeckLayerIds.has(layerId);
  }

  protected resolveGeoArrowDeckHost(): GeoArrowDeckOverlayHost | null {
    if (this.geoArrowDeckHost) return this.geoArrowDeckHost;
    const shared = getGeoArrowDeckOverlayHost();
    if (!shared) return null;
    if (shared.getBoundMap) {
      if (!this.map || shared.getBoundMap() !== this.map) {
        return null;
      }
    }
    return shared;
  }

  private refreshGeoArrowDeckDescriptors(): void {
    const host = this.resolveGeoArrowDeckHost();
    if (!host || this.geoArrowDeckLayerIds.size === 0) return;
    // Opacity-only refresh (e.g. story-map fade frames): reuse the cached
    // descriptor and its GPU binary buffers instead of reallocating per-vertex
    // colors on every animation frame.
    const updated: GeoArrowDeckLayerDescriptor[] = [];
    for (const prevDesc of this.geoArrowDeckDescriptors) {
      const layer = this.syncedLayers.find((item) => item.id === prevDesc.id);
      if (!layer) continue;
      const rawOpacity =
        this.geoArrowLiveStoryOpacities.get(layer.id) ??
        this.storyOpacities.get(layer.id) ??
        layer.opacity;
      const opacity = Math.max(0, Math.min(1, rawOpacity));
      if (prevDesc.opacity === opacity && prevDesc.visible === layer.visible) {
        updated.push(prevDesc);
      } else {
        updated.push({ ...prevDesc, opacity, visible: layer.visible });
      }
    }
    this.geoArrowDeckDescriptors = updated;
    this.publishGeoArrowDeckDescriptors(updated);
  }

  /**
   * Resolve a layer's rendered GeoJSON from its live MapLibre source.
   *
   * The store only keeps inline GeoJSON for layers added from in-memory data;
   * URL-backed layers (remote GeoJSON, or Parquet/Shapefile converted in the
   * browser) keep their features only in the MapLibre source. Reading the
   * source lets callers such as the story-map HTML export inline those features
   * even when the layer record carries no `geojson`, so the export renders the
   * same data as the live map (#936).
   *
   * @param layerId GeoLibre store layer id.
   * @returns The source's FeatureCollection, or null when it has none.
   */
  async getLayerGeoJson(layerId: string): Promise<FeatureCollection | null> {
    if (!this.map) return null;
    const map = this.map;
    // Layers routed through the zero-copy GeoArrow deck.gl path have no
    // MapLibre source, and the vector tiles drawn in their place over terrain
    // cannot be read back; materialize the rendered GeoArrow batch directly so
    // exports (e.g. StoryMapPanel) match the live map even if inline geojson differs.
    if (this.geoArrowDeckLayerIds.has(layerId) || this.terrainNativeLayerIds.has(layerId)) {
      const syncedLayer = this.syncedLayers.find((item) => item.id === layerId);
      const renderedBatch = resolveLayerGeoArrow(syncedLayer);
      return renderedBatch
        ? (geoArrowToFeatureCollection(renderedBatch) as FeatureCollection)
        : null;
    }
    for (const nativeId of this.getNativeLayerIdsByLayerId(layerId)) {
      const styleLayer = map.getLayer(nativeId);
      const sourceId =
        styleLayer && "source" in styleLayer
          ? (styleLayer as { source?: unknown }).source
          : undefined;
      if (typeof sourceId !== "string") continue;
      const source = map.getSource(sourceId);
      if (source?.type !== "geojson") continue;
      try {
        const data = await (source as maplibregl.GeoJSONSource).getData();
        // `getData()` returns the source's original data spec: the inline
        // FeatureCollection for sources set via setData (in-browser-converted
        // layers), or the raw URL string for URL-backed sources. The `"features"`
        // guard skips the string case so the export omits such a layer rather
        // than embedding a bare URL.
        if (data && typeof data === "object" && "features" in data) {
          return data as FeatureCollection;
        }
      } catch {
        // A source still loading (or a URL that failed) has no usable data;
        // fall through so the export simply omits this layer's features.
      }
    }
    return null;
  }

  /**
   * Read the live MapLibre raster source spec backing a project layer.
   *
   * Service-backed raster layers registered by plugins (e.g. Planetary
   * Computer scenes) carry no tile or TileJSON URL in their store record — the
   * plugin builds the source directly on the map. Reading the live source back
   * lets the story-map HTML export inline those layers instead of silently
   * dropping them (#1272). Only http(s) URLs are returned; a source backed by
   * an app-internal protocol (blob:, pmtiles:, geolibre:, …) cannot load in a
   * standalone page.
   *
   * @param layerId GeoLibre store layer id.
   * @returns The serialized raster source spec, or null when the layer has no
   *   embeddable raster source.
   */
  getLayerRasterSource(layerId: string): Record<string, unknown> | null {
    if (!this.map) return null;
    const map = this.map;
    for (const nativeId of this.getNativeLayerIdsByLayerId(layerId)) {
      const styleLayer = map.getLayer(nativeId);
      const sourceId =
        styleLayer && "source" in styleLayer
          ? (styleLayer as { source?: unknown }).source
          : undefined;
      if (typeof sourceId !== "string") continue;
      const source = map.getSource(sourceId);
      if (source?.type !== "raster") continue;
      const spec = (source as maplibregl.RasterTileSource).serialize() as
        | Record<string, unknown>
        | undefined;
      if (!spec || typeof spec !== "object") continue;
      const httpUrl = (value: unknown): value is string =>
        typeof value === "string" && /^https?:\/\//i.test(value);
      // Prefer the TileJSON `url` over `tiles`, mirroring MapLibre's own
      // precedence when a raster source carries both. serialize() returns the
      // constructor options (load() extends the instance, not _options), but
      // if that ever changes, url-first also keeps the export pointing at the
      // stable TileJSON endpoint rather than a resolved tile template that
      // could embed a time-limited token.
      if (httpUrl(spec.url)) {
        const { tiles: _tiles, ...rest } = spec;
        return rest;
      }
      const tiles = Array.isArray(spec.tiles) ? spec.tiles.filter(httpUrl) : [];
      if (tiles.length > 0) {
        const { url: _url, ...rest } = spec;
        return { ...rest, tiles };
      }
    }
    return null;
  }

  /**
   * Fade a project layer in or out for story-map playback.
   *
   * Story chapters change layer opacity as the reader scrolls. The chapter's
   * opacity takes the place of the layer opacity (the Layers panel slider), so
   * a polygon styled with a 0.45 fill draws at 0.45 for a chapter at 1 and at
   * 0.09 for one at 0.2. This writes the MapLibre paint properties directly
   * instead of going through the store, so playback never marks the project
   * dirty or pushes undo history. Call {@link restoreLayerStyles} when
   * playback ends to reset opacities.
   *
   * @param layerId GeoLibre store layer id to fade.
   * @param opacity Target opacity, clamped to the 0-1 range.
   * @param durationMs Optional transition duration in milliseconds. Pass 0 for
   *   an instant change (overriding MapLibre's default 300 ms paint
   *   transition); leave undefined to keep the default fade.
   */
  setStoryLayerOpacity(layerId: string, opacity: number, durationMs?: number): void {
    const layer = this.applyStoryLayerOpacity(layerId, opacity, durationMs);
    if (layer && isBasemapOccluderCandidate(layer)) {
      this.applyBasemapVisibility();
    }
  }

  private applyStoryLayerOpacity(
    layerId: string,
    opacity: number,
    durationMs?: number,
    preserveActiveFade = false,
  ): GeoLibreLayer | undefined {
    if (!this.map) return undefined;
    const clamped = Math.min(1, Math.max(0, opacity));
    this.storyOpacities.set(layerId, clamped);
    const layer = this.syncedLayers.find((item) => item.id === layerId);
    if (!layer) return undefined;
    if (this.geoArrowDeckLayerIds.has(layerId)) {
      if (preserveActiveFade && this.geoArrowStoryFadeFrames.has(layerId)) {
        this.refreshGeoArrowDeckDescriptors();
        return layer;
      }
      const prevOpacity =
        this.geoArrowLiveStoryOpacities.get(layerId) ??
        this.geoArrowDeckDescriptors.find((d) => d.id === layerId)?.opacity ??
        layer.opacity;
      this.cancelGeoArrowStoryFades(layerId);
      const effectiveDuration = durationMs ?? 0;
      if (
        effectiveDuration > 0 &&
        Math.abs(clamped - prevOpacity) > 1e-4 &&
        typeof requestAnimationFrame === "function"
      ) {
        const startTime = typeof performance !== "undefined" ? performance.now() : Date.now();
        const step = () => {
          this.geoArrowStoryFadeFrames.delete(layerId);
          const now = typeof performance !== "undefined" ? performance.now() : Date.now();
          const progress = Math.min(1, (now - startTime) / effectiveDuration);
          const current = prevOpacity + (clamped - prevOpacity) * progress;
          this.geoArrowLiveStoryOpacities.set(layerId, current);
          try {
            this.refreshGeoArrowDeckDescriptors();
          } catch (error) {
            this.geoArrowLiveStoryOpacities.delete(layerId);
            throw error;
          }
          if (progress < 1) {
            this.geoArrowStoryFadeFrames.set(layerId, requestAnimationFrame(step));
          } else {
            this.geoArrowLiveStoryOpacities.delete(layerId);
          }
        };
        this.geoArrowLiveStoryOpacities.set(layerId, prevOpacity);
        this.geoArrowStoryFadeFrames.set(layerId, requestAnimationFrame(step));
        return layer;
      }
      this.refreshGeoArrowDeckDescriptors();
      return layer;
    }
    for (const nativeId of this.getStoryStyleLayerIds(layer)) {
      const styleLayer = this.map.getLayer(nativeId);
      if (!styleLayer) continue;
      const props = OPACITY_PAINT_PROPERTIES[styleLayer.type] ?? [];
      for (const prop of props) {
        if (typeof durationMs === "number" && durationMs >= 0) {
          setDynamicPaintProperty(this.map, nativeId, `${prop}-transition`, {
            duration: durationMs,
          });
        }
        setDynamicPaintProperty(
          this.map,
          nativeId,
          prop,
          this.storyPaintValue(layer, nativeId, prop, clamped),
        );
      }
    }
    return layer;
  }

  /**
   * The value a story fade writes for one opacity paint property: the synced
   * value rescaled from the layer's own opacity to the chapter's, so the
   * style's own translucency survives the fade (see
   * {@link storyScaledPaintValue}).
   *
   * @param layer The synced store layer.
   * @param nativeId MapLibre style layer id.
   * @param prop Paint property name.
   * @param opacity The chapter's opacity, clamped to 0-1.
   * @returns The paint value to write.
   */
  private storyPaintValue(
    layer: GeoLibreLayer,
    nativeId: string,
    prop: string,
    opacity: number,
  ): unknown {
    const key = `${nativeId}\u0000${prop}`;
    const current = this.map ? getDynamicPaintProperty(this.map, nativeId, prop) : undefined;
    const entry = this.storyPaintBases.get(key);
    const base = entry && styleValuesEqual(current, entry.written) ? entry.base : current;
    // Only opacities scale with the layer opacity; hillshade exaggeration does not.
    const scaled = prop.endsWith("-opacity")
      ? storyScaledPaintValue(base, layer.opacity, opacity)
      : undefined;
    const value = scaled ?? storyPaintOpacity(layer, nativeId, prop, opacity);
    this.storyPaintBases.set(key, { base, written: value });
    return value;
  }

  /**
   * Every MapLibre style layer a story fade must reach for a project layer:
   * its primary render layers plus the companion symbology `syncLayers` draws
   * beside them (inverted fill, line decorations, geometry-generator output).
   * The companions are internal (`geolibre:internal`) and so deliberately
   * absent from `getCandidateStyleLayers`, which feeds identify and the
   * layer control; without them a chapter that fades a layer out leaves its
   * centroids or buffers on screen (discussion #2326).
   */
  private getStoryStyleLayerIds(layer: GeoLibreLayer): string[] {
    const ids = this.getNativeLayerIds(layer);
    if (layer.type === "pmtiles") {
      // Vector archives draw their own line decorations, one per source layer.
      const seen = new Set(ids);
      for (const id of pmtilesLineDecorationLayerIds(layer)) {
        if (!seen.has(id) && this.map?.getLayer(id)) ids.push(id);
      }
      return ids;
    }
    if (layer.type !== "geojson") return ids;
    const seen = new Set(ids);
    for (const id of [
      invertedFillLayerId(layer.id),
      lineDecorationLayerId(layer.id),
      generatorFillLayerId(layer.id),
      generatorLineLayerId(layer.id),
      generatorCircleLayerId(layer.id),
      generatorArrowLayerId(layer.id),
    ]) {
      if (!seen.has(id) && this.map?.getLayer(id)) ids.push(id);
    }
    return ids;
  }

  /**
   * Re-apply layer styles from the last synced layers, undoing any direct paint
   * changes made during story-map playback by {@link setStoryLayerOpacity}.
   */
  restoreLayerStyles(): void {
    this.stopStoryCamera();
    this.cancelGeoArrowStoryFades();
    this.storyOpacities.clear();
    this.storyPaintBases.clear();
    // Clear any opacity transitions left over from playback first, otherwise the
    // restored values animate back in (potentially over a multi-second fade).
    if (this.map) {
      for (const layer of this.syncedLayers) {
        for (const nativeId of this.getStoryStyleLayerIds(layer)) {
          const styleLayer = this.map.getLayer(nativeId);
          if (!styleLayer) continue;
          for (const prop of OPACITY_PAINT_PROPERTIES[styleLayer.type] ?? []) {
            setDynamicPaintProperty(this.map, nativeId, `${prop}-transition`, {
              duration: 0,
            });
          }
        }
      }
    }
    this.resetLayerSyncCache();
    this.syncLayers(this.syncedLayers);
  }

  /** Token guarding deferred arrival and rotation against later chapter changes. */
  protected storyCameraToken = 0;

  /**
   * The arrival/rotate-on-settle listener currently awaiting its move, kept so
   * it can be detached deterministically (on the next chapter or on presenter
   * exit) instead of relying solely on self-removal after an eventual moveend.
   */
  protected pendingRotateHandler:
    | ((event: maplibregl.MapLibreEvent & { storyCameraToken?: number }) => void)
    | null = null;

  stopStoryCamera(): void {
    this.storyCameraToken++;
    if (this.pendingRotateHandler) {
      this.map?.off("moveend", this.pendingRotateHandler);
      this.pendingRotateHandler = null;
    }
    this.map?.stop();
  }

  syncLayers(layers: GeoLibreLayer[]): void {
    if (!this.isStyleReady() || !this.map) return;
    const map = this.map;
    if (this.syncedMapInstance !== map) {
      this.resetLayerSyncCache();
      this.syncedMapInstance = map;
    }

    const nextIds = layers.map((l) => l.id);
    const nextIdSet = new Set(nextIds);
    for (const id of this.storyOpacities.keys()) {
      if (!nextIdSet.has(id)) this.storyOpacities.delete(id);
    }
    for (const id of this.geoArrowFilterMasks.keys()) {
      if (!nextIdSet.has(id)) this.geoArrowFilterMasks.delete(id);
    }
    const previousLayers = new Map(this.syncedLayers.map((layer) => [layer.id, layer]));
    // Built once for the whole pass: every removal below asks the same question of the same list.
    const survivingSourceIds = externalSourceIdsFor(layers);
    for (const id of this.layerIds) {
      if (!nextIdSet.has(id)) {
        this.syncedLayerSnapshots.delete(id);
        this.geoArrowDeckLayerIds.delete(id);
        removeLayerFromMap(
          map,
          id,
          previousLayers.get(id),
          survivingSourceIds,
          this.allowExternalBridge,
        );
      }
    }

    const sameOrder =
      nextIds.length === this.layerIds.length &&
      nextIds.every((id, index) => id === this.layerIds[index]);
    const ellipsoidId = getActiveEllipsoid().id;
    let structureChangedAbove = false;
    let liveOrder: string[] | undefined =
      typeof map.getLayersOrder === "function" ? map.getLayersOrder() : undefined;
    const initialStyleOrder = liveOrder ?? (map.getStyle().layers ?? []).map(({ id }) => id);
    const styleOrderIndex = new Map(initialStyleOrder.map((id, index) => [id, index]));

    const refreshStyleOrder = (): void => {
      liveOrder = typeof map.getLayersOrder === "function" ? map.getLayersOrder() : undefined;
      const styleOrder = liveOrder ?? (map.getStyle().layers ?? []).map(({ id }) => id);
      styleOrderIndex.clear();
      for (const [index, id] of styleOrder.entries()) styleOrderIndex.set(id, index);
    };

    // A logical layer can render through several MapLibre style layers. KML
    // icon points, for example, use a symbol companion plus a fallback circle
    // for features without icons. Anchor beneath whichever companion is
    // currently lowest in the real style order so the inserted layer cannot
    // split that logical layer in two.
    const bottommostCandidateId = (layer: GeoLibreLayer): string | undefined => {
      let bottommostId: string | undefined;
      let bottommostIndex = Number.POSITIVE_INFINITY;
      for (const { id } of this.getCandidateStyleLayers(layer)) {
        const index = styleOrderIndex.get(id);
        if (index !== undefined && index < bottommostIndex) {
          bottommostId = id;
          bottommostIndex = index;
        }
      }
      return bottommostId;
    };

    // Reads positions from styleOrderIndex, which mirrors liveOrder whenever
    // getLayersOrder exists (the only case this check runs).
    const isImmediatelyBeforeInLiveOrder = (
      layerId: string,
      beforeId: string | undefined,
    ): boolean => {
      const idx = styleOrderIndex.get(layerId);
      if (idx === undefined) return false;
      if (!beforeId) return idx === styleOrderIndex.size - 1;
      const beforeIdx = styleOrderIndex.get(beforeId);
      return beforeIdx !== undefined && idx + 1 === beforeIdx;
    };

    const nativeSpanFor = (
      layer: GeoLibreLayer,
      order: readonly string[] | undefined,
    ): { firstNativeLayerId: string | undefined; lastNativeLayerId: string | undefined } => {
      const styleIds = this.getStoryStyleLayerIds(layer).filter((id) => Boolean(map.getLayer(id)));
      if (styleIds.length === 0) {
        return { firstNativeLayerId: undefined, lastNativeLayerId: undefined };
      }
      if (styleIds.length === 1) {
        return { firstNativeLayerId: styleIds[0], lastNativeLayerId: styleIds[0] };
      }
      if (!order) {
        return {
          firstNativeLayerId: styleIds[0],
          lastNativeLayerId: styleIds[styleIds.length - 1],
        };
      }
      const idSet = new Set(styleIds);
      let firstNativeLayerId: string | undefined;
      let lastNativeLayerId: string | undefined;
      for (const id of order) {
        if (!idSet.has(id)) continue;
        if (firstNativeLayerId === undefined) firstNativeLayerId = id;
        lastNativeLayerId = id;
      }
      return { firstNativeLayerId, lastNativeLayerId };
    };

    // Top-down (`layers` is bottom-to-top, so the last entry is the topmost).
    // Each layer is placed *beneath* the first style layer belonging to a layer
    // above it, so every anchor must already sit where this pass wants it.
    // Walking bottom-up would anchor a layer to a neighbour that has not been
    // moved yet, which mis-stacks the whole map for one pass whenever a layer's
    // native style layers appear out of band. An Add Vector Layer restore does
    // exactly that: its control adds the layers on top of the style once the
    // data has loaded, long after the first sync pass ran. A later sync would
    // converge, but a map-only embed (`?maponly`) has no panels to trigger one,
    // so the wrong stack is what the viewer keeps looking at. See
    // opengeos/GeoLibre#1404.
    this.ensureGeoArrowHostListener();
    const deckHost = this.resolveGeoArrowDeckHost();
    const hadGeoArrowDeckLayers = this.geoArrowDeckLayerIds.size > 0;
    const prevDescriptorsById = new Map(
      this.geoArrowDeckDescriptors.map((descriptor) => [descriptor.id, descriptor]),
    );
    const nextGeoArrowIds = new Set<string>();
    const topDownGeoArrowDescriptors: GeoArrowDeckLayerDescriptor[] = [];
    let geoArrowDeckChanged = false;
    // deck.gl draws these layers at sea level, so 3D terrain covers them or, on
    // the globe, they appear out of place over high ground.
    // MapLibre puts its own layers on the terrain, so it takes them over.
    // `getTerrain` is optional-chained so test doubles without it still work.
    const terrainOn = Boolean(map.getTerrain?.());
    this.terrainNativeLayerIds.clear();

    let beforeStyleLayerId: string | undefined;
    for (let index = layers.length - 1; index >= 0; index -= 1) {
      const layer = layers[index];
      const beforeId = beforeStyleLayerId ?? this.getExternalBeforeStyleLayerId(layer);
      const prev = this.syncedLayerSnapshots.get(layer.id);
      const external = isExternalNativeLayer(layer) || isVectorControlLayer(layer);
      const geoarrow = resolveLayerGeoArrow(layer);
      const zoomDependent = hasZoomDependentClusterFilter([layer]) || hasLineGapLabels([layer]);
      const zoom = zoomDependent ? map.getZoom() : undefined;
      const canUseGeoArrowDeck =
        deckHost !== null &&
        !this.activeCrs &&
        !external &&
        canRenderLayerWithGeoArrowDeck(layer, geoarrow);
      if (canUseGeoArrowDeck && terrainOn) this.terrainNativeLayerIds.add(layer.id);
      const useGeoArrowDeck = canUseGeoArrowDeck && !terrainOn;
      const activeMask = this.geoArrowFilterMasks.get(layer.id);
      const filterMask = useGeoArrowDeck ? activeMask : undefined;

      if (useGeoArrowDeck && geoarrow) {
        nextGeoArrowIds.add(layer.id);
        const unchanged =
          prev &&
          prev.renderedViaGeoArrowDeck === true &&
          prev.layer === layer &&
          prev.beforeId === beforeId &&
          prev.geoarrow === geoarrow &&
          prev.filterMask === filterMask &&
          prevDescriptorsById.has(layer.id);
        if (unchanged) {
          topDownGeoArrowDescriptors.push(prevDescriptorsById.get(layer.id)!);
          continue;
        }
        // Drop any MapLibre native layers/sources if this layer transitioned
        // from native rendering to the zero-copy GeoArrow deck.gl path.
        if (!prev || prev.renderedViaGeoArrowDeck !== true) {
          removeLayerFromMap(map, layer.id, layer, survivingSourceIds, this.allowExternalBridge);
        }
        const effectiveOpacity =
          this.geoArrowLiveStoryOpacities.get(layer.id) ??
          this.storyOpacities.get(layer.id) ??
          layer.opacity;
        const descriptor = buildGeoArrowDeckLayerDescriptor(
          layer.id,
          geoarrow,
          buildGeoArrowDeckOptionsFromLayer(layer, {
            opacity: effectiveOpacity,
            beforeId,
            filterMask,
          }),
        );
        topDownGeoArrowDescriptors.push(descriptor);
        geoArrowDeckChanged = true;
        this.syncedLayerSnapshots.set(layer.id, {
          layer,
          beforeId,
          geoarrow,
          ellipsoidId,
          zoom,
          firstNativeLayerId: undefined,
          lastNativeLayerId: undefined,
          renderedViaGeoArrowDeck: true,
          filterMask,
        });
        continue;
      }

      if (
        !external &&
        prev &&
        prev.renderedViaGeoArrowDeck !== true &&
        prev.layer === layer &&
        prev.beforeId === beforeId &&
        prev.geoarrow === geoarrow &&
        prev.filterMask === activeMask &&
        prev.ellipsoidId === ellipsoidId &&
        prev.zoom === zoom &&
        (prev.firstNativeLayerId === undefined || Boolean(map.getLayer(prev.firstNativeLayerId)))
      ) {
        if (liveOrder) {
          // Verify live stack adjacency so external map.moveLayer() calls and
          // upper-layer beforeId moves still re-anchor lower layers.
          if (
            prev.lastNativeLayerId === undefined ||
            isImmediatelyBeforeInLiveOrder(prev.lastNativeLayerId, beforeId)
          ) {
            beforeStyleLayerId = bottommostCandidateId(layer) ?? beforeStyleLayerId;
            continue;
          }
        } else if (sameOrder && !structureChangedAbove) {
          beforeStyleLayerId = bottommostCandidateId(layer) ?? beforeStyleLayerId;
          continue;
        }
      }

      let layerToSync = layer;
      if (activeMask && !external && layer.type === "geojson") {
        const sourceFc = layer.geojson ?? materializeLayerGeoJson(layer, { cache: true });
        if (sourceFc) {
          const filteredFc: FeatureCollection = {
            ...sourceFc,
            features: sourceFc.features.filter((_, featureIndex) => activeMask[featureIndex] === 1),
          };
          layerToSync = {
            ...layer,
            geojson: filteredFc,
            geoarrow: undefined,
            datasetId: undefined,
          };
        }
      }

      syncLayer(map, layerToSync, beforeId, this.allowExternalBridge);
      refreshStyleOrder();
      const { firstNativeLayerId, lastNativeLayerId } = nativeSpanFor(layer, liveOrder);
      if (
        !prev ||
        prev.beforeId !== beforeId ||
        prev.firstNativeLayerId !== firstNativeLayerId ||
        prev.lastNativeLayerId !== lastNativeLayerId
      ) {
        structureChangedAbove = true;
      }
      this.syncedLayerSnapshots.set(layer.id, {
        layer,
        beforeId,
        geoarrow,
        ellipsoidId,
        zoom,
        firstNativeLayerId,
        lastNativeLayerId,
        renderedViaGeoArrowDeck: false,
        filterMask: activeMask,
      });
      beforeStyleLayerId = bottommostCandidateId(layer) ?? beforeStyleLayerId;
    }
    const nextGeoArrowDescriptors = topDownGeoArrowDescriptors.reverse();
    const orderOrMembershipChanged =
      nextGeoArrowDescriptors.length !== this.geoArrowDeckDescriptors.length ||
      nextGeoArrowDescriptors.some((d, i) => d.id !== this.geoArrowDeckDescriptors[i]?.id);
    this.geoArrowDeckLayerIds.clear();
    for (const id of nextGeoArrowIds) this.geoArrowDeckLayerIds.add(id);
    if (
      deckHost &&
      (geoArrowDeckChanged || orderOrMembershipChanged || !this.geoArrowDeckPublished)
    ) {
      this.geoArrowDeckDescriptors = nextGeoArrowDescriptors;
      this.publishGeoArrowDeckDescriptors(nextGeoArrowDescriptors);
    } else if (!deckHost && hadGeoArrowDeckLayers) {
      this.geoArrowDeckDescriptors = [];
      this.geoArrowDeckPublished = true;
    }
    this.layerIds = nextIds;
    this.syncedLayers = layers;
    // Saving a presentation annotation (or changing another layer) syncs the
    // whole stack. Preserve chapter fades on the original layers, including
    // companion symbology and plugin-owned native layers. Keep syncedLayers
    // unmodified so exiting can restore the actual project opacity.
    for (const [id, opacity] of this.storyOpacities) {
      this.applyStoryLayerOpacity(id, opacity, undefined, true);
    }
    // Blend modes are read inside the render loop rather than from a paint
    // property, so a mode that changed without any other paint change still
    // needs a frame asking for it. The repaint is gated on THIS controller's
    // own view of the modes, not on whether the shared registry changed: the
    // registry is module-level, so in a split view the first pane to sync would
    // otherwise win the diff and leave the other panes on the previous mode
    // until an unrelated event forced them to redraw.
    syncLayerBlendModes(layers);
    const blendSignature = blendModeSignature(layers);
    if (blendSignature !== this.blendSignature) {
      this.blendSignature = blendSignature;
      map.triggerRepaint();
    }
    removeUnusedValueArrowImages(map, layers);
    const styleLayers = map.getStyle().layers ?? [];
    this.applyBasemapVisibility(styleLayers);
    this.applyBasemapOpacity(styleLayers);
    this.publishLayerDisplayNames(layers);
    this.refreshLayerControl();
    this.syncLayerControlState();
    this.syncClusterZoomListener(layers);
    this.syncPendingNativeFilterListener(layers);
    void this.bufferResync.afterSync(layers);
    this.syncTerrainListener();
  }

  /**
   * Sync again once a control's native layers reach the map.
   *
   * See {@link hasPendingExternalNativeFilters}: a control-owned layer's
   * MapLibre layers can arrive after the sync pass that should have filtered
   * them, and a restore that reproduces the saved store layer exactly leaves no
   * store change to trigger another pass. Without this, reopening a project
   * whose vector layer carries a persisted filter renders the full dataset.
   *
   * @param layers The layers just synced.
   */
  private syncPendingNativeFilterListener(layers: GeoLibreLayer[]): void {
    const map = this.map;
    const wanted = map !== null && hasPendingExternalNativeFilters(map, layers);
    if (wanted === (this.pendingNativeFilterHandler !== null)) return;
    if (!wanted || !map) {
      this.removePendingNativeFilterListener();
      return;
    }
    const handler = () => {
      if (this.pendingNativeFilterHandler !== handler || !this.map) return;
      // Style events also fire for the control's own intermediate work, so wait
      // until every pending layer is actually there before spending a sync.
      if (hasPendingExternalNativeFilters(this.map, this.syncedLayers)) return;
      this.removePendingNativeFilterListener();
      this.syncLayers(this.syncedLayers);
    };
    this.pendingNativeFilterHandler = handler;
    map.on("styledata", handler);
  }

  protected removePendingNativeFilterListener(): void {
    if (!this.pendingNativeFilterHandler) return;
    this.map?.off("styledata", this.pendingNativeFilterHandler);
    this.pendingNativeFilterHandler = null;
  }

  /**
   * Keep a `zoomend` resync attached exactly while some clustered layer holds a
   * zoom-dependent authored filter, or some layer draws contour-style gap labels.
   *
   * MapLibre clusters at the source, so such a filter is pre-applied to the
   * source data once per sync rather than re-evaluated by the renderer with the
   * live camera. Without this the layer would keep whatever the filter said at
   * the zoom it was last synced at — a `[">=", ["zoom"], 8]` filter would hide
   * the layer forever. Nothing is attached for the ordinary layer, and the
   * pre-filter returns its previous collection when a zoom changes no outcome,
   * so an attached listener does not re-cluster on every step either.
   *
   * @param layers The layers just synced.
   */
  private syncClusterZoomListener(layers: GeoLibreLayer[]): void {
    // Contour-style gap labels are placed for one zoom bucket, so they need
    // the same resync to re-place (and re-cut) when the zoom changes.
    const wanted = hasZoomDependentClusterFilter(layers) || hasLineGapLabels(layers);
    if (wanted === (this.clusterZoomHandler !== null)) return;
    if (!wanted) {
      this.removeClusterZoomListener();
      return;
    }
    const handler = () => {
      if (this.clusterZoomHandler !== handler) return;
      this.syncLayers(this.syncedLayers);
    };
    this.clusterZoomHandler = handler;
    this.map?.on("zoomend", handler);
  }

  protected removeClusterZoomListener(): void {
    if (!this.clusterZoomHandler) return;
    this.map?.off("zoomend", this.clusterZoomHandler);
    this.clusterZoomHandler = null;
  }

  /**
   * Keep a `terrain` resync attached exactly while 3D terrain decides which
   * renderer draws some layer. Switching terrain changes no layer record, so
   * nothing else would sync the layers again.
   */
  private syncTerrainListener(): void {
    const wanted = this.geoArrowDeckLayerIds.size > 0 || this.terrainNativeLayerIds.size > 0;
    if (wanted === (this.terrainHandler !== null)) return;
    if (!wanted) {
      this.removeTerrainListener();
      return;
    }
    let syncQueued = false;
    const handler = () => {
      // Replacing the DEM switches terrain off and on again in one go. Sync once
      // that is over, or the layers' tiles would be dropped and built again.
      if (syncQueued) return;
      syncQueued = true;
      queueMicrotask(() => {
        syncQueued = false;
        if (this.terrainHandler !== handler) return;
        this.syncLayers(this.syncedLayers);
      });
    };
    this.terrainHandler = handler;
    this.map?.on("terrain", handler);
  }

  protected removeTerrainListener(): void {
    if (!this.terrainHandler) return;
    this.map?.off("terrain", this.terrainHandler);
    this.terrainHandler = null;
  }

  private styleLoadHandler: (() => void) | null = null;

  private styleReloadHandler: (() => void) | null = null;

  protected clearStyleSyncListeners(): void {
    if (this.styleReloadHandler) {
      this.map?.off("style.load", this.styleReloadHandler);
      this.styleReloadHandler = null;
    }
    if (this.styleLoadHandler) {
      this.map?.off("style.load", this.styleLoadHandler);
      this.map?.off("load", this.styleLoadHandler);
      this.styleLoadHandler = null;
    }
    this.storyPaintBases.clear();
  }

  waitAndSyncLayers(layers: GeoLibreLayer[]): void {
    if (!this.map) return;

    if (!this.styleReloadHandler) {
      this.styleReloadHandler = () => {
        this.resetLayerSyncCache();
        if (!this.styleLoadHandler) this.syncLayers(this.syncedLayers);
      };
      this.map.on("style.load", this.styleReloadHandler);
    }

    if (this.styleLoadHandler) {
      this.map.off("style.load", this.styleLoadHandler);
      this.map.off("load", this.styleLoadHandler);
    }

    const run = () => {
      if (this.styleLoadHandler !== run) return;
      this.map?.off("load", run);
      this.map?.off("style.load", run);
      this.styleLoadHandler = null;
      this.syncLayers(layers);
    };
    this.styleLoadHandler = run;

    if (this.isStyleReady()) {
      run();
    } else {
      this.map.once("load", run);
      this.map.once("style.load", run);
    }
  }

  protected applyBasemapVisibility(styleLayers?: readonly maplibregl.LayerSpecification[]): void {
    if (!this.isStyleReady() || !this.map) return;
    const map = this.map;
    const resolvedStyleLayers = styleLayers ?? map.getStyle().layers ?? [];
    const basemapLayers = this.getBasemapStyleLayers(resolvedStyleLayers);
    const hasOccludable = basemapLayers.some((layer) =>
      OCCLUDABLE_BASEMAP_LAYER_TYPES.has(layer.type),
    );
    const { occluded, zoomRanges } =
      this.basemapVisible && hasOccludable
        ? this.computeBasemapOcclusion(resolvedStyleLayers)
        : { occluded: new Set<string>(), zoomRanges: [] };
    this.syncBasemapOcclusionZoomListener(zoomRanges);

    for (const layer of basemapLayers) {
      try {
        const visibility = this.basemapVisible && !occluded.has(layer.id) ? "visible" : "none";
        const current = map.getLayoutProperty(layer.id, "visibility");
        if (current !== visibility && !(current === undefined && visibility === "visible")) {
          map.setLayoutProperty(layer.id, "visibility", visibility);
        }
      } catch {
        // Some third-party custom style layers may not expose layout properties.
      }
    }
  }

  // A basemap raster drawn above the vector basemap's fill-extrusion layers
  // (e.g. building-3d) covers them visually (MapLibre's opaquePassCutoff
  // skips them for the opaque pass), but their geometry still writes depth,
  // so any 3D layer drawn later is clipped by that hidden depth (#3874).
  // With terrain on, the basemap's labels, circles and heatmaps also show
  // through the raster at high zoom (#781); see OCCLUDABLE_BASEMAP_LAYER_TYPES.
  // Recomputed on sync, story-opacity fades (tracking the target opacity
  // immediately without transition timers), and zoom-bound crossings so the
  // extrusions return once the raster is hidden, faded, out of zoom range,
  // moved below them, or removed.
  private computeBasemapOcclusion(styleLayers: readonly maplibregl.LayerSpecification[]): {
    occluded: Set<string>;
    zoomRanges: BasemapOcclusionZoomRange[];
  } {
    const occluded = new Set<string>();
    const zoomRanges: BasemapOcclusionZoomRange[] = [];
    if (!this.isStyleReady() || !this.map) return { occluded, zoomRanges };

    // Only fully opaque, visible basemap-control or Esri Wayback imagery
    // rasters count as occluders:
    // a translucent raster (including one faded by story playback) must not
    // hide buildings. Nor must a transparent overlay (labels, traffic,
    // railways, trails): the catalog adds those at full opacity, but the style
    // and its buildings show through everywhere they draw nothing. Nor must
    // a raster with a blend mode other than normal: it mixes with what is
    // drawn beneath it, so the basemap still contributes to the result.
    const opaqueRasters = new Set<string>();
    for (const layer of this.syncedLayers) {
      const effectiveOpacity = this.storyOpacities.get(layer.id) ?? layer.opacity;
      if (
        !isBasemapOccluderCandidate(layer) ||
        isTransparentBasemapOverlay(layer) ||
        isBlending(layer.style?.blendMode) ||
        !layer.visible ||
        effectiveOpacity < 1
      ) {
        continue;
      }
      const nativeLayerIds = layer.metadata.nativeLayerIds;
      if (Array.isArray(nativeLayerIds)) {
        for (const id of nativeLayerIds) {
          if (typeof id === "string") opaqueRasters.add(id);
        }
      }
    }
    if (opaqueRasters.size === 0) return { occluded, zoomRanges };

    const currentZoom = this.map.getZoom();
    let rasterAbove = false;
    for (let i = styleLayers.length - 1; i >= 0; i -= 1) {
      const styleLayer = styleLayers[i];
      if (OCCLUDABLE_BASEMAP_LAYER_TYPES.has(styleLayer.type) && rasterAbove) {
        occluded.add(styleLayer.id);
      }
      if (styleLayer.type === "raster" && opaqueRasters.has(styleLayer.id)) {
        const layout = styleLayer.layout as { visibility?: string } | undefined;
        if (layout?.visibility === "none") continue;
        const paint = styleLayer.paint as { "raster-opacity"?: unknown } | undefined;
        const paintOpacity = paint?.["raster-opacity"];
        if (paintOpacity !== undefined && (typeof paintOpacity !== "number" || paintOpacity < 1)) {
          continue;
        }
        const minzoom = typeof styleLayer.minzoom === "number" ? styleLayer.minzoom : undefined;
        const maxzoom = typeof styleLayer.maxzoom === "number" ? styleLayer.maxzoom : undefined;
        const inZoomRange =
          !Number.isFinite(currentZoom) || isZoomInRange(currentZoom, minzoom, maxzoom);
        if ((minzoom !== undefined && minzoom > MIN_LAYER_ZOOM) || maxzoom !== undefined) {
          zoomRanges.push({ minzoom, maxzoom, active: inZoomRange });
        }
        if (inZoomRange) rasterAbove = true;
      }
    }
    return { occluded, zoomRanges };
  }

  private syncBasemapOcclusionZoomListener(zoomRanges: BasemapOcclusionZoomRange[]): void {
    this.basemapOcclusionZoomRanges = zoomRanges;
    if (zoomRanges.length === 0) {
      this.removeBasemapOcclusionZoomListener();
      return;
    }
    if (this.basemapOcclusionZoomHandler || !this.map) return;
    const handler = () => {
      if (this.basemapOcclusionZoomHandler !== handler || !this.map) return;
      const zoom = this.map.getZoom();
      if (!Number.isFinite(zoom)) return;
      const crossed = this.basemapOcclusionZoomRanges.some(
        (range) => isZoomInRange(zoom, range.minzoom, range.maxzoom) !== range.active,
      );
      if (crossed) this.applyBasemapVisibility();
    };
    this.basemapOcclusionZoomHandler = handler;
    this.map.on("zoom", handler);
  }

  protected removeBasemapOcclusionZoomListener(): void {
    this.basemapOcclusionZoomRanges = [];
    if (!this.basemapOcclusionZoomHandler) return;
    this.map?.off("zoom", this.basemapOcclusionZoomHandler);
    this.basemapOcclusionZoomHandler = null;
  }

  protected applyBasemapOpacity(styleLayers?: readonly maplibregl.LayerSpecification[]): void {
    if (!this.isStyleReady()) return;

    for (const layer of this.getBasemapStyleLayers(styleLayers)) {
      const properties = OPACITY_PAINT_PROPERTIES[layer.type] ?? [];
      for (const property of properties) {
        this.setBasemapPaintOpacity(layer.id, property);
      }
    }
  }

  /**
   * Show the basemap's place labels in `basemapLabelLanguage`, or restore the
   * style's own labels when it is null. Only symbol layers whose text-field
   * reads a name are rewritten (see localizeBasemapTextField); the original
   * text-field is kept per layer so switching language never compounds.
   */
  protected applyBasemapLabelLanguage(
    styleLayers?: readonly maplibregl.LayerSpecification[],
  ): void {
    const map = this.map;
    if (!map || !this.isStyleReady()) return;
    for (const layer of this.getBasemapStyleLayers(styleLayers)) {
      if (layer.type !== "symbol") continue;
      let original: unknown;
      let current: unknown;
      try {
        if (!this.basemapOriginalTextFields.has(layer.id)) {
          this.basemapOriginalTextFields.set(
            layer.id,
            map.getLayoutProperty(layer.id, "text-field"),
          );
        }
        original = this.basemapOriginalTextFields.get(layer.id);
        current = map.getLayoutProperty(layer.id, "text-field");
      } catch {
        // Some third-party custom style layers may not expose layout properties.
        continue;
      }
      const next =
        (this.basemapLabelLanguage
          ? localizeBasemapTextField(original, this.basemapLabelLanguage)
          : undefined) ?? original;
      if (styleValuesEqual(current, next)) continue;
      try {
        map.setLayoutProperty(layer.id, "text-field", next as never);
      } catch (error) {
        console.warn(`Could not localize the labels of basemap layer ${layer.id}`, error);
        // Do not leave a previous language's labels on the layer.
        try {
          if (next !== original) map.setLayoutProperty(layer.id, "text-field", original as never);
        } catch {
          // The layer rejects layout changes altogether; nothing to restore.
        }
      }
    }
  }

  private setBasemapPaintOpacity(layerId: string, property: string): void {
    if (!this.map) return;

    let originalPaintValues = this.basemapOriginalPaintValues.get(layerId);
    if (!originalPaintValues) {
      originalPaintValues = new Map<string, unknown>();
      this.basemapOriginalPaintValues.set(layerId, originalPaintValues);
    }
    if (!originalPaintValues.has(property)) {
      originalPaintValues.set(property, getDynamicPaintProperty(this.map, layerId, property));
    }

    const original = originalPaintValues.get(property);
    const opacity =
      this.basemapOpacity >= 1
        ? original
        : typeof original === "number"
          ? original * this.basemapOpacity
          : this.basemapOpacity;
    try {
      const current = getDynamicPaintProperty(this.map, layerId, property);
      if (styleValuesEqual(current, opacity)) return;
      setDynamicPaintProperty(this.map, layerId, property, opacity);
    } catch {
      // Some third-party custom style layers may not expose paint properties.
    }
  }
}

import { type GeoLibreLayer, useAppStore } from "@geolibre/core";
import { createColormapTexture } from "@developmentseed/deck.gl-raster/gpu-modules";
import type { AutoStats } from "maplibre-gl-raster";
import {
  COLORMAP_TEXTURE_WIDTH,
  RASTER_MIN_CUSTOM_COLORS,
  type RasterBandStats,
  type RasterSymbology,
  buildContinuousColormapRgba,
  buildSteppedColormapRgba,
  hasCustomColors,
  needsGpuColormap,
  savedRasterSymbology,
} from "./raster-symbology";
import {
  RASTER_SOURCE_KIND,
  isRasterControlStoreLayer,
  isRasterStoreSyncSuspended,
  savedRasterState,
} from "./raster-layer-sync";
import { colormapColors, warmColormapColors } from "./colormap-colors";

// These types mirror undocumented private members of the maplibre-gl-raster
// LayerManager (re-verified against v0.12.0) and the deck.gl-raster Colormap
// module name (deck.gl-raster v0.7.0). Access is feature-detected and falls
// back to a no-op rather than throwing -- re-verify these names AND the
// "colormap" module name when bumping either dependency.
type GpuTexture = { destroy?: () => void };
type RenderPipelineModule = {
  module?: { name?: string };
  props?: Record<string, unknown>;
};
type RenderTileResult = { renderPipeline?: RenderPipelineModule[] } | null;
type RenderTileFn = (data: unknown) => RenderTileResult;
type RasterLayerLike = {
  id: string;
  state?: { mode?: string; colormap?: string };
};
type RasterLayerManager = {
  _device?: unknown;
  _colormapTexture?: unknown;
  _renderTileFor?: (layer: RasterLayerLike) => RenderTileFn;
  _rebuild?: () => void;
  _deps?: { geolibreClassifiedPatched?: boolean };
};
type ControlWithManager = {
  _layerManager?: RasterLayerManager;
  getRaster?: (id: string) => RasterInfoLike | undefined;
  getEngine?: () => string;
  setEngine?: (engine: "maplibre-gl-raster") => void;
};
type RasterInfoLike = {
  source?: { kind: "url"; url: string } | { kind: "file"; fileName: string; objectUrl: string };
};

type ClassificationEntry = {
  symbology: RasterSymbology;
  state: ReturnType<typeof savedRasterState>;
  /** Whether the ramp is reversed (from `rasterState.reversed`); baked into
   * the injected texture. */
  reversed: boolean;
  /** Cache key for the built textures (breaks + ramp + colors + opacity + reverse). */
  key: string;
  /**
   * The built texture per map. Each split-view pane renders on its own GPU
   * device, which cannot sample a texture another device created.
   */
  textures: Map<RasterLayerManager, { key: string; texture: GpuTexture }>;
};

function destroyTextures(entry: ClassificationEntry | undefined): void {
  if (!entry) return;
  for (const { texture } of entry.textures.values()) texture.destroy?.();
  entry.textures.clear();
}

/** Reads `rasterState.reversed` from a store layer's metadata. */
function readRasterReversed(layer: GeoLibreLayer): boolean {
  const raw = layer.metadata.rasterState;
  return (
    !!raw &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    (raw as Record<string, unknown>).reversed === true
  );
}

/** Reads the persisted raster render mode, defaulting like the control. */
function readRasterMode(layer: GeoLibreLayer): string {
  const raw = layer.metadata.rasterState;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "rgb";
  return typeof (raw as Record<string, unknown>).mode === "string"
    ? String((raw as Record<string, unknown>).mode)
    : "rgb";
}

// Per-layer classification state and built GPU textures. Module-global to
// match the single mounted raster control (see maplibre-raster.ts).
const entries = new Map<string, ClassificationEntry>();
// Keyed by layerId: computeAutoStats derives every band in one GeoTIFF pass,
// so caching the whole AutoStats lets band-picker switches hit the cache
// instead of re-scanning the file, and keeps the key aligned with the
// disposal key below (so eviction actually matches).
const statsCache = new Map<string, AutoStats>();
const statsInflight = new Map<string, AbortController>();
let storeUnsubscribe: (() => void) | null = null;

function symbologyKey(
  symbology: RasterSymbology,
  reversed: boolean,
  state: ReturnType<typeof savedRasterState>,
): string {
  return JSON.stringify([
    symbology.classified,
    // The renderer's value window only reaches the continuous branch (it maps
    // texture columns back to data values for opacity). A stepped colormap
    // ignores it, so leaving it out of the key keeps rescale / stretch / gamma
    // edits from needlessly rebuilding a classified layer's GPU texture.
    symbology.classified ? null : [state.rescale, state.stretch, state.gamma],
    symbology.breaks,
    symbology.ramp,
    symbology.customColors ?? null,
    symbology.classOpacities ?? null,
    reversed,
  ]);
}

/**
 * Installs the per-layer symbology injection on a raster control. Wraps the
 * LayerManager's `_renderTileFor` so a single-band layer renders through the
 * unchanged upstream pipeline (composite / nodata / rescale / stretch) but,
 * when classified, using a custom ramp or range opacity, samples a GeoLibre-built colormap
 * texture instead of the shared named-colormap sprite (reversal baked in).
 * Built-in continuous ramps without range opacity use the upstream control.
 * Idempotent and feature-detected: if the private surface is missing it warns
 * once and leaves the control untouched.
 *
 * @param control - The mounted maplibre-gl-raster control.
 */
export function installRasterClassification(control: unknown): void {
  const manager = (control as ControlWithManager)._layerManager;
  if (
    !manager ||
    typeof manager._renderTileFor !== "function" ||
    typeof createColormapTexture !== "function"
  ) {
    console.warn(
      "[GeoLibre] Raster classification unavailable: maplibre-gl-raster internals not found (re-verify on dependency bump).",
    );
    return;
  }

  manager._deps ??= {};
  if (!manager._deps.geolibreClassifiedPatched) {
    const originalRenderTileFor = manager._renderTileFor.bind(manager);
    manager._renderTileFor = (layer: RasterLayerLike): RenderTileFn => {
      const renderTile = originalRenderTileFor(layer);
      const entry = entries.get(layer.id);
      // Plain named ramps pass through; range opacity also needs a texture.
      if (
        layer.state?.mode !== "single" ||
        !entry ||
        !needsGpuColormap(entry.symbology) ||
        !manager._device
      ) {
        return renderTile;
      }
      return (data: unknown): RenderTileResult => {
        const result = renderTile(data);
        const pipeline = result?.renderPipeline;
        if (!Array.isArray(pipeline)) return result;
        const texture = ensureTexture(manager, entry);
        if (!texture) return result;
        // Swap ONLY the trailing colormap module's texture; every other module
        // (composite, nodata, rescale, stretch, gamma) is reused as built
        // upstream, so nodata transparency and the rescale window behave
        // identically to the named-colormap path. Any reversal is already baked
        // into the injected texture, so the shader uniform must stay false or
        // the two cancel out.
        const patched = pipeline.map((mod) =>
          mod?.module?.name === "colormap"
            ? {
                ...mod,
                props: {
                  ...mod.props,
                  colormapTexture: texture,
                  colormapIndex: 0,
                  reversed: false,
                },
              }
            : mod,
        );
        return { ...result, renderPipeline: patched };
      };
    };
    manager._deps.geolibreClassifiedPatched = true;
  }

  subscribeToStore();
}

function ensureTexture(manager: RasterLayerManager, entry: ClassificationEntry): GpuTexture | null {
  const key = symbologyKey(entry.symbology, entry.reversed, entry.state);
  const built = entry.textures.get(manager);
  if (built?.key === key) return built.texture;
  built?.texture.destroy?.();
  entry.textures.delete(manager);
  try {
    const { classified, breaks, ramp, customColors, classOpacities } = entry.symbology;
    const reversed = entry.reversed;
    // Resolve both named and custom colors for the injected texture. Sprite
    // ramps may need warming; reconcile invalidates the fallback when ready.
    const custom =
      customColors && customColors.length >= RASTER_MIN_CUSTOM_COLORS ? customColors : undefined;
    const rgba = classified
      ? buildSteppedColormapRgba(
          breaks,
          ramp,
          reversed,
          custom ?? colormapColors(ramp) ?? undefined,
          classOpacities,
        )
      : buildContinuousColormapRgba(
          custom ?? colormapColors(ramp) ?? ["#000000", "#ffffff"],
          reversed,
          {
            breaks,
            classOpacities,
            range: entry.state.rescale?.[0],
            stretch: entry.state.stretch,
            gamma: entry.state.gamma,
          },
        );
    // The DOM ImageData ctor types its buffer as ArrayBuffer (not the wider
    // ArrayBufferLike the Uint8ClampedArray generic carries); the runtime
    // buffer is a plain ArrayBuffer, so narrow it for the type checker.
    const imageData = new ImageData(
      rgba as Uint8ClampedArray<ArrayBuffer>,
      COLORMAP_TEXTURE_WIDTH,
      1,
    );
    const texture = createColormapTexture(manager._device as never, imageData) as GpuTexture;
    entry.textures.set(manager, { key, texture });
    return texture;
  } catch (error) {
    console.error("[GeoLibre] Failed to build raster classification texture", error);
    return null;
  }
}

/**
 * Reconciles the classification registry with the current store layers and
 * triggers a re-render when a classified layer's symbology changes. Driven by
 * the store subscription so the UI only has to write `metadata.rasterSymbology`.
 * Split-view panes need it even without a main control, which the main map
 * lacks while another engine (Cesium, ArcGIS) draws it.
 */
function reconcile(): void {
  const rasterControl = currentControl as ControlWithManager | null;
  if (!rasterControl?._layerManager && paneManagers.size === 0) return;

  const layers = useAppStore.getState().layers;
  const seen = new Set<string>();
  let changed = false;

  for (const layer of layers) {
    if (!isRasterControlStoreLayer(layer)) continue;
    seen.add(layer.id);
    const symbology = savedRasterSymbology(layer);
    const existing = entries.get(layer.id);

    // Drop stale textures when the layer returns to a plain named ramp.
    if (!symbology || !needsGpuColormap(symbology)) {
      if (existing) {
        destroyTextures(existing);
        entries.delete(layer.id);
        changed = true;
      }
      continue;
    }

    // Discrete and custom colormaps are injected into the deck.gl GPU
    // pipeline. The alternate WASM and TiTiler engines bypass that pipeline,
    // so leaving either selected makes the UI report classification while the
    // map still draws a continuous ramp. Move to the renderer that can honor
    // the requested symbology; the control's engine picker updates with it.
    if (
      readRasterMode(layer) === "single" &&
      typeof rasterControl?.setEngine === "function" &&
      rasterControl.getEngine?.() !== "maplibre-gl-raster"
    ) {
      rasterControl.setEngine("maplibre-gl-raster");
    }

    // Reverse lives on rasterState (the control renders it for built-in ramps;
    // the injected texture bakes it here for classified / custom).
    const reversed = readRasterReversed(layer);
    const state = savedRasterState(layer);
    const key = symbologyKey(symbology, reversed, state);
    if (!existing) {
      entries.set(layer.id, { symbology, reversed, state, key, textures: new Map() });
      changed = true;
    } else if (existing.key !== key) {
      existing.symbology = symbology;
      existing.state = state;
      existing.reversed = reversed;
      existing.key = key;
      // Texture rebuilt lazily on next render via ensureTexture's key check.
      changed = true;
    }

    // An injected sprite colormap (named, not a built-in ramp, no custom
    // colors) needs its colors sampled from the renderer's sprite. Warm the
    // cache and, once the colors arrive, drop the stale fallback texture and
    // re-render. symbologyKey can't see the async colors, so invalidate here.
    if (!hasCustomColors(symbology) && colormapColors(symbology.ramp) === null) {
      const id = layer.id;
      const ramp = symbology.ramp;
      void warmColormapColors(ramp).then((colors) => {
        if (!colors) return;
        const current = entries.get(id);
        if (!current || current.symbology.ramp !== ramp) return;
        destroyTextures(current);
        rebuildMaps();
      });
    }
  }

  // Drop entries for rasters that left the store.
  for (const id of [...entries.keys()]) {
    if (!seen.has(id)) {
      destroyTextures(entries.get(id));
      entries.delete(id);
      changed = true;
    }
  }

  if (changed) rebuildMaps();
}

function subscribeToStore(): void {
  storeUnsubscribe ??= useAppStore.subscribe((state, previous) => {
    if (state.layers === previous.layers) return;
    // Skip the control->store echo: when the control rewrites a store layer
    // from its own state (e.g. after setRasterState), symbology is unchanged,
    // so reconciling again is wasted work.
    if (isRasterStoreSyncSuspended()) return;
    // Cheap guard: only reconcile when a control-managed raster is present.
    if (
      !state.layers.some(isRasterControlStoreLayer) &&
      !previous.layers.some(isRasterControlStoreLayer)
    ) {
      return;
    }
    reconcile();
  });
}

// The main map's control, set by installRasterClassification's caller.
let currentControl: unknown = null;

// The split-view panes' raster managers. They draw the entries the main
// control reconciles, so they only have to redraw when those change.
const paneManagers = new Set<RasterLayerManager>();

/** Redraw the main map and every split-view pane. */
function rebuildMaps(): void {
  (currentControl as ControlWithManager | null)?._layerManager?._rebuild?.();
  for (const pane of paneManagers) pane._rebuild?.();
}

/**
 * Give a split-view pane's raster control the same classified and custom
 * colormaps as the main map.
 *
 * @param control - The pane's mounted raster control.
 * @returns Releases the pane's textures; call it before removing the control.
 */
export function attachPaneRasterClassification(control: unknown): () => void {
  installRasterClassification(control);
  const manager = (control as ControlWithManager)._layerManager;
  if (!manager) return () => {};
  paneManagers.add(manager);
  // Without a main control nothing has read the store's symbology yet.
  if (!currentControl) reconcile();
  return () => {
    paneManagers.delete(manager);
    for (const entry of entries.values()) {
      entry.textures.get(manager)?.texture.destroy?.();
      entry.textures.delete(manager);
    }
    if (!currentControl && paneManagers.size === 0) disposeAllRasterClassification();
  };
}

/**
 * Points the classification manager at the active control and performs an
 * initial reconcile. Call after the control mounts (and on project restore).
 *
 * @param control - The mounted raster control.
 */
export function activateRasterClassification(control: unknown): void {
  currentControl = control;
  installRasterClassification(control);
  reconcile();
}

/**
 * Disposes a single layer's classification texture (on raster removal).
 *
 * @param layerId - The layer id.
 */
export function disposeRasterClassification(layerId: string): void {
  destroyTextures(entries.get(layerId));
  entries.delete(layerId);
  statsCache.delete(layerId);
  statsInflight.get(layerId)?.abort();
  statsInflight.delete(layerId);
}

/**
 * Disposes all classification textures and detaches the store subscription
 * (on control teardown). While split-view panes still draw classified rasters,
 * only the main map's textures go; the last pane to close releases the rest.
 */
export function disposeAllRasterClassification(): void {
  currentControl = null;
  if (paneManagers.size > 0) {
    for (const entry of entries.values()) {
      for (const [manager, { texture }] of entry.textures) {
        if (paneManagers.has(manager)) continue;
        texture.destroy?.();
        entry.textures.delete(manager);
      }
    }
    return;
  }
  for (const entry of entries.values()) destroyTextures(entry);
  entries.clear();
  for (const controller of statsInflight.values()) controller.abort();
  statsInflight.clear();
  statsCache.clear();
  storeUnsubscribe?.();
  storeUnsubscribe = null;
}

function sourceUrl(info: RasterInfoLike | undefined): string | null {
  const source = info?.source;
  if (!source) return null;
  if (source.kind === "url") return source.url;
  if (source.kind === "file") return source.objectUrl;
  return null;
}

function bandStatsFromAuto(stats: AutoStats, band: number): RasterBandStats | null {
  // Only fall back to the averaged global block when per-band stats are
  // unavailable entirely; if the per-band map exists but lacks this band,
  // the global average would be wrong for it, so report unknown instead.
  const perBand = stats.perBand ? (stats.perBand.get(band) ?? null) : stats.global;
  if (!perBand) return null;
  return {
    min: perBand.min,
    max: perBand.max,
    histogram: [...perBand.histogram],
  };
}

/**
 * Fetches (and caches) a band's min/max/histogram for classification breaks,
 * reading the GeoTIFF via the same loader the control uses. Aborts any prior
 * in-flight request for the layer.
 *
 * For a locally-produced (file-backed) raster the control's source snapshot may
 * not expose a URL, so callers can pass `fallbackUrl` (the layer's session blob
 * URL, `metadata.localBytesUrl`) to read the bytes directly.
 *
 * @param layerId - The layer id.
 * @param band - The 1-indexed band to summarize.
 * @param fallbackUrl - A blob/URL to read when the control has no source URL.
 * @returns The band statistics, or null when the source is unavailable.
 */
export async function getRasterBandStats(
  layerId: string,
  band: number,
  fallbackUrl?: string | null,
): Promise<RasterBandStats | null> {
  const cached = statsCache.get(layerId);
  if (cached) return bandStatsFromAuto(cached, band);

  const info = (currentControl as ControlWithManager | null)?.getRaster?.(layerId);
  const url = sourceUrl(info) ?? fallbackUrl ?? null;
  if (!url) return null;

  statsInflight.get(layerId)?.abort();
  const controller = new AbortController();
  statsInflight.set(layerId, controller);
  try {
    const { computeAutoStats, loadGeoTIFF } = await import("maplibre-gl-raster");
    const tiff = await loadGeoTIFF(url);
    const auto = await computeAutoStats(tiff, controller.signal);
    statsCache.set(layerId, auto);
    return bandStatsFromAuto(auto, band);
  } catch (error) {
    if (!controller.signal.aborted) {
      console.warn(`[GeoLibre] Failed to compute raster statistics for layer "${layerId}"`, error);
    }
    return null;
  } finally {
    if (statsInflight.get(layerId) === controller) {
      statsInflight.delete(layerId);
    }
  }
}

export { RASTER_SOURCE_KIND };

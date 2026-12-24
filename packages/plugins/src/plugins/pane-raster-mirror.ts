import { styleValue, type GeoLibreLayer } from "@geolibre/core";
import type { Map as MapLibreMap } from "maplibre-gl";
import type { RasterControl, RasterLayerState, RenderEngine } from "maplibre-gl-raster";
import { isRasterControlStoreLayer, savedRasterState } from "./raster-layer-sync";
import {
  RASTER_MOSAIC_METADATA_KEY,
  rasterMosaicFile,
  rasterMosaicOf,
} from "./raster-mosaic-manifest";
import { needsGpuColormap, savedRasterSymbology } from "./raster-symbology";

/** The raster control operations {@link PaneRasterMirror} uses. */
export type PaneRasterControl = Pick<
  RasterControl,
  | "addRaster"
  | "getRasters"
  | "removeRaster"
  | "reorderRaster"
  | "setRasterBeforeId"
  | "setRasterState"
>;

/** A mounted pane control and the function that takes it off the map again. */
export interface MountedPaneRasterControl {
  control: PaneRasterControl;
  /** Ask for an engine; see {@link paneRenderEngine} for the one it gets. */
  setEngine: (engine: RenderEngine) => void;
  remove: () => void;
}

/** Injectable so tests can run the diffing without a map or a GPU. */
export interface PaneRasterMirrorDeps {
  mountControl: (map: MapLibreMap) => Promise<MountedPaneRasterControl>;
  resolveSource: (layer: GeoLibreLayer) => Promise<string | File | null>;
}

interface PaneRasterSource {
  key: unknown;
  /** Undefined while resolving, null once it could not be read. */
  source?: string | File | null;
}

interface MirroredRaster {
  /** Identity of the data the raster was loaded from; a change reloads it. */
  sourceKey: unknown;
  /** Serialized state last pushed to the control. */
  state: string;
  beforeId: string | null;
  /** Its data did not load. Hiding the raster drops it, so showing it retries. */
  failed?: boolean;
}

/**
 * What identifies a raster's data: its remote URL, its mosaic manifest, or the
 * session URL of a local file. Compared by identity, so a large manifest is
 * never serialized. Null while the layer has nothing to read from.
 */
function rasterSourceKey(layer: GeoLibreLayer): unknown {
  if (typeof layer.source.url === "string" && layer.source.url) return layer.source.url;
  return layer.metadata[RASTER_MOSAIC_METADATA_KEY] ?? layer.metadata.localBytesUrl ?? null;
}

/** The control state for a layer, whose visibility and opacity are the pane's. */
function paneRasterState(layer: GeoLibreLayer): Partial<RasterLayerState> {
  return {
    ...savedRasterState(layer),
    visible: layer.visible,
    opacity: layer.opacity,
    minZoom: styleValue(layer.style, "minZoom"),
    maxZoom: styleValue(layer.style, "maxZoom"),
  };
}

/**
 * The one engine a pane draws its rasters with. It is the main control's, which
 * every raster it manages records. A raster added while Cesium or ArcGIS draws
 * the main map records none, so classes there still ask for the GPU engine.
 */
function rasterEngine(layers: GeoLibreLayer[]): RenderEngine {
  const classified = layers.some((layer) => {
    const symbology = savedRasterSymbology(layer);
    return !!symbology && needsGpuColormap(symbology) && savedRasterState(layer).mode === "single";
  });
  if (classified) return "maplibre-gl-raster";
  const engine = layers[0]?.metadata.rasterRenderEngine;
  return engine === "maplibre-gl-raster" || engine === "titiler" ? engine : "cog-tiler-wasm";
}

/**
 * The engine a pane may use for the one its rasters ask for.
 *
 * TiTiler sends each raster's address, signature included, to a server, and
 * the recorded engine comes from the project file. So it is used only while the
 * main control runs it, which takes a choice made in this session. The GPU
 * engine cannot draw on a custom projection.
 *
 * @param requested - The engine the pane's rasters ask for.
 * @param mainEngine - The main control's engine, if there is a main control.
 * @param customProjection - Whether the pane's map uses a custom projection.
 */
export function paneRenderEngine(
  requested: RenderEngine,
  mainEngine: RenderEngine | undefined,
  customProjection: boolean,
): RenderEngine {
  if (requested === "titiler" && mainEngine !== "titiler") return "cog-tiler-wasm";
  if (requested === "maplibre-gl-raster" && customProjection) return "cog-tiler-wasm";
  return requested;
}

/** Resolve what the control should read, the way a project restore does. */
async function resolvePaneRasterSource(layer: GeoLibreLayer): Promise<string | File | null> {
  const url = layer.source.url;
  if (typeof url === "string" && url) {
    const { readablePaneRasterUrl } = await import("./maplibre-raster");
    return readablePaneRasterUrl(layer, url);
  }
  const mosaic = rasterMosaicOf(layer.metadata);
  if (mosaic) return rasterMosaicFile(mosaic);
  const bytesUrl = layer.metadata.localBytesUrl;
  if (typeof bytesUrl !== "string" || !bytesUrl) return null;
  // The control tells a VRT or a mosaic from a GeoTIFF by its file name, which
  // a blob URL does not carry.
  const fileName = layer.sourcePath?.split(/[\\/]/).pop() ?? "";
  if (bytesUrl.startsWith("blob:") && /\.(vrt|json)$/i.test(fileName)) {
    return new File([await (await fetch(bytesUrl)).blob()], fileName);
  }
  return bytesUrl;
}

const DEFAULT_DEPS: PaneRasterMirrorDeps = {
  // Imported on first use: the raster stack is large, and most split views
  // never show a raster.
  mountControl: async (map) => (await import("./maplibre-raster")).mountPaneRasterControl(map),
  resolveSource: resolvePaneRasterSource,
};

/**
 * Draws the project's `maplibre-gl-raster` rasters on a secondary split-view
 * pane (GeoLibre#4286).
 *
 * The raster control renders only onto the map it is mounted on, so each pane
 * gets a hidden control of its own. It follows the pane's layers, never writes
 * to the store, and uses the store's layer ids so the pane's layer sync can
 * order its rasters among the other layers.
 */
export class PaneRasterMirror {
  private mounted: MountedPaneRasterControl | null = null;
  private readonly applied = new Map<string, MirroredRaster>();
  /** Sources of visible rasters not on the pane yet. An unreadable one stays
   * here, so it is reported and tried once. */
  private readonly sources = new Map<string, PaneRasterSource>();
  private readonly resolving = new Set<Promise<void>>();
  private readonly beforeIds = new Map<string, string | null>();
  private desired: GeoLibreLayer[] = [];
  private running: Promise<void> | null = null;
  private dirty = false;
  private destroyed = false;

  constructor(
    private readonly map: MapLibreMap,
    private readonly deps: PaneRasterMirrorDeps = DEFAULT_DEPS,
  ) {}

  /**
   * Follow the pane's layers. Calls made while one is being applied collapse
   * into a single further pass over the latest layers.
   *
   * @param layers - The pane's layers, bottom to top, with its own overrides
   *   and the group visibility and opacity folded in.
   * @returns Settles once the pane's sources are resolved and applied.
   */
  sync(layers: GeoLibreLayer[]): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    this.desired = layers.filter(isRasterControlStoreLayer);
    this.schedule();
    return this.settled();
  }

  /**
   * The layers to hand the pane's layer sync. A raster added while Cesium or
   * ArcGIS draws the main map carries none of the bookkeeping layer sync orders
   * a raster by, so fill in what the main MapLibre control would have written.
   *
   * @param layers - The pane's layers.
   */
  paneLayers(layers: GeoLibreLayer[]): GeoLibreLayer[] {
    return layers.map((layer) =>
      isRasterControlStoreLayer(layer) && layer.metadata.externalDeckLayer !== true
        ? {
            ...layer,
            metadata: { ...layer.metadata, externalDeckLayer: true, nativeLayerIds: [layer.id] },
          }
        : layer,
    );
  }

  /**
   * Draw a raster beneath a style layer of the pane, or on top without one.
   *
   * @param layerId - The store layer id.
   * @param beforeId - The style layer to draw beneath.
   */
  setBeforeId(layerId: string, beforeId: string | undefined): void {
    this.beforeIds.set(layerId, beforeId ?? null);
    this.applyBeforeId(layerId);
  }

  destroy(): void {
    this.destroyed = true;
    this.applied.clear();
    this.sources.clear();
    this.beforeIds.clear();
    const mounted = this.mounted;
    this.mounted = null;
    mounted?.remove();
  }

  private applyBeforeId(layerId: string): void {
    const entry = this.applied.get(layerId);
    const beforeId = this.beforeIds.get(layerId) ?? null;
    if (!entry || !this.mounted || entry.beforeId === beforeId) return;
    entry.beforeId = beforeId;
    this.mounted.control.setRasterBeforeId(layerId, beforeId);
  }

  private schedule(): void {
    this.dirty = true;
    this.running ??= this.run();
  }

  private async settled(): Promise<void> {
    while (this.running || this.resolving.size > 0) {
      await this.running;
      await Promise.all(this.resolving);
    }
  }

  /**
   * Resolve a raster's source, then apply it in a pass of its own: a slow
   * signature must not hold up changes to the rasters already drawn.
   */
  private resolve(layer: GeoLibreLayer): void {
    const entry: PaneRasterSource = { key: rasterSourceKey(layer) };
    this.sources.set(layer.id, entry);
    const task = this.deps
      .resolveSource(layer)
      .catch((error: unknown) => {
        console.error(`[GeoLibre] Could not read raster "${layer.name}" for a pane`, error);
        return null;
      })
      .then((source) => {
        this.resolving.delete(task);
        entry.source = source;
        if (!this.destroyed && this.sources.get(layer.id) === entry) this.schedule();
      });
    this.resolving.add(task);
  }

  private async run(): Promise<void> {
    while (this.dirty && !this.destroyed) {
      this.dirty = false;
      try {
        await this.reconcile(this.desired);
      } catch (error) {
        console.error("[GeoLibre] Failed to draw rasters on a split-view pane", error);
      }
    }
    // Cleared in the same tick as the last check of `dirty`, so a change that
    // lands right after it starts a new run instead of being lost.
    this.running = null;
  }

  private async reconcile(layers: GeoLibreLayer[]): Promise<void> {
    // Layer sync also orders layers this mirror never draws (Zarr, 3D Tiles).
    const ids = new Set(layers.map((layer) => layer.id));
    for (const id of this.beforeIds.keys()) if (!ids.has(id)) this.beforeIds.delete(id);
    // Hiding an unreadable raster, or giving it new data, allows another try.
    const visibleKeys = new Map(
      layers.filter((layer) => layer.visible).map((layer) => [layer.id, rasterSourceKey(layer)]),
    );
    for (const [id, { key }] of this.sources) {
      if (!visibleKeys.has(id) || visibleKeys.get(id) !== key) this.sources.delete(id);
    }
    // A raster hidden in this pane is not loaded until it is first shown.
    const wanted = layers.filter((layer) => layer.visible || this.applied.has(layer.id));
    if (!this.mounted) {
      if (wanted.length === 0) return;
      const mounted = await this.deps.mountControl(this.map);
      if (this.destroyed) {
        mounted.remove();
        return;
      }
      this.mounted = mounted;
    }
    const { control } = this.mounted;

    const wantedById = new Map(wanted.map((layer) => [layer.id, layer]));
    for (const [id, entry] of this.applied) {
      const layer = wantedById.get(id);
      const retry = entry.failed && !layer?.visible;
      if (layer && !retry && rasterSourceKey(layer) === entry.sourceKey) continue;
      control.removeRaster(id);
      this.applied.delete(id);
    }
    if (wanted.length === 0) return;

    // One control has one engine, as on the main map.
    this.mounted.setEngine(rasterEngine(wanted));

    for (const layer of wanted) {
      const state = paneRasterState(layer);
      const serialized = JSON.stringify(state);
      const entry = this.applied.get(layer.id);
      if (entry) {
        if (entry.state !== serialized) {
          entry.state = serialized;
          control.setRasterState(layer.id, state);
        }
        continue;
      }
      if (!layer.visible) continue;
      const pending = this.sources.get(layer.id);
      if (!pending) this.resolve(layer);
      const source = pending?.source;
      if (!source) continue;
      this.sources.delete(layer.id);
      const beforeId = this.beforeIds.get(layer.id) ?? null;
      const added: MirroredRaster = {
        sourceKey: rasterSourceKey(layer),
        state: serialized,
        beforeId,
      };
      this.applied.set(layer.id, added);
      // Not awaited: the raster is listed at once, and one slow header must not
      // hold up the others. A failed one stays listed, so it is not retried on
      // every layer change.
      control
        .addRaster(source, {
          id: layer.id,
          name: layer.name,
          state,
          zoomTo: false,
          ...(beforeId ? { beforeId } : {}),
        })
        .catch((error: unknown) => {
          added.failed = true;
          if (this.destroyed) return;
          console.error(`[GeoLibre] Failed to draw raster "${layer.name}" on a pane`, error);
          // It may have been hidden while it was loading.
          if (this.applied.get(layer.id) === added) this.schedule();
        });
    }

    // Rasters that share a beforeId draw in the control's own order.
    wanted
      .filter((layer) => this.applied.has(layer.id))
      .forEach((layer, index) => {
        if (control.getRasters()[index]?.id !== layer.id) control.reorderRaster(layer.id, index);
      });
  }
}

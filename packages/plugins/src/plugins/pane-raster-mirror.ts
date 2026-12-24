import { styleValue, type GeoLibreLayer } from "@geolibre/core";
import type { Map as MapLibreMap } from "maplibre-gl";
import type { RasterControl, RasterLayerState, RenderEngine } from "maplibre-gl-raster";
import { isRasterControlStoreLayer, savedRasterState } from "./raster-layer-sync";
import {
  RASTER_MOSAIC_METADATA_KEY,
  rasterMosaicFile,
  rasterMosaicOf,
} from "./raster-mosaic-manifest";

/** The raster control operations {@link PaneRasterMirror} uses. */
export type PaneRasterControl = Pick<
  RasterControl,
  | "addRaster"
  | "getEngine"
  | "getRasters"
  | "removeRaster"
  | "reorderRaster"
  | "setEngine"
  | "setRasterBeforeId"
  | "setRasterState"
>;

/** A mounted pane control and the function that takes it off the map again. */
export interface MountedPaneRasterControl {
  control: PaneRasterControl;
  remove: () => void;
}

/** Injectable so tests can run the diffing without a map or a GPU. */
export interface PaneRasterMirrorDeps {
  mountControl: (map: MapLibreMap, engine: RenderEngine) => Promise<MountedPaneRasterControl>;
  resolveSource: (layer: GeoLibreLayer) => Promise<string | File | null>;
}

interface MirroredRaster {
  /** Identity of the data the raster was loaded from; a change reloads it. */
  sourceKey: unknown;
  /** Serialized state last pushed to the control. */
  state: string;
  beforeId: string | null;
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

function rasterEngine(layer: GeoLibreLayer): RenderEngine {
  const engine = layer.metadata.rasterRenderEngine;
  return engine === "maplibre-gl-raster" || engine === "titiler" ? engine : "cog-tiler-wasm";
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
  mountControl: async (map, engine) =>
    (await import("./maplibre-raster")).mountPaneRasterControl(map, engine),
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
   */
  sync(layers: GeoLibreLayer[]): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    this.desired = layers.filter(isRasterControlStoreLayer);
    this.dirty = true;
    this.running ??= this.run().finally(() => {
      this.running = null;
    });
    return this.running;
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

  private async run(): Promise<void> {
    while (this.dirty && !this.destroyed) {
      this.dirty = false;
      try {
        await this.reconcile(this.desired);
      } catch (error) {
        console.error("[GeoLibre] Failed to draw rasters on a split-view pane", error);
      }
    }
  }

  private async reconcile(layers: GeoLibreLayer[]): Promise<void> {
    // A raster hidden in this pane is not loaded until it is first shown.
    const wanted = layers.filter((layer) => layer.visible || this.applied.has(layer.id));
    if (!this.mounted) {
      if (wanted.length === 0) return;
      const mounted = await this.deps.mountControl(this.map, rasterEngine(wanted[0]));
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
      if (layer && rasterSourceKey(layer) === entry.sourceKey) continue;
      control.removeRaster(id);
      this.applied.delete(id);
      if (!layer) this.beforeIds.delete(id);
    }
    if (wanted.length === 0) return;

    // One control has one engine, as on the main map.
    const engine = rasterEngine(wanted[0]);
    if (control.getEngine() !== engine) control.setEngine(engine);

    const sources = new Map(
      await Promise.all(
        wanted
          .filter((layer) => layer.visible && !this.applied.has(layer.id))
          .map(async (layer) => {
            const source = await this.deps.resolveSource(layer).catch((error: unknown) => {
              console.error(`[GeoLibre] Could not read raster "${layer.name}" for a pane`, error);
              return null;
            });
            return [layer.id, source] as const;
          }),
      ),
    );
    if (this.destroyed) return;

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
      const source = sources.get(layer.id);
      if (!source) continue;
      const beforeId = this.beforeIds.get(layer.id) ?? null;
      this.applied.set(layer.id, {
        sourceKey: rasterSourceKey(layer),
        state: serialized,
        beforeId,
      });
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
          if (this.destroyed) return;
          console.error(`[GeoLibre] Failed to draw raster "${layer.name}" on a pane`, error);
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

import type { GeoLibreLayer } from "@geolibre/core";
import { Map as MapLibreMap } from "maplibre-gl";
import {
  CESIUM_IMAGE_BITMAP_OPTIONS,
  ProtocolImageryProvider,
  type DecodedTile,
} from "./cesium-protocol-imagery";
import { createLayerSync, type LayerSync } from "./headless";
import { arcgisVectorStyle } from "./vector-style";

// The MapLibre drape (issue #2284): tile-backed vector layers on the globe.
//
// There is no native Cesium renderer for Mapbox Vector Tiles, and deck.gl has
// no Cesium interop, so `vector-tiles`, vector PMTiles, and vector MBTiles
// had no globe representation. Rather than re-implement the Style Spec per
// kind, the globe runs one hidden MapLibre map the size of a single tile,
// hands it the very same store layers through the 2D `syncLayer` path, and
// asks it to draw one Web Mercator tile at a time: `jumpTo` the tile's centre
// at its zoom, wait for `idle`, read the canvas back. Each rendered tile is
// handed to Cesium through the bridged imagery provider, so the globe,
// terrain, and 3D Tiles compose on top as they do for any imagery.
//
// Known limits, by construction: draped content is flat (no extrusion),
// labels are placed per tile (no cross-tile collision), the second map is a
// second WebGL context and render loop, and tiles render one after another.
// All draped layers share one Cesium imagery layer, stacked at the topmost
// draped layer's position, so a native imagery layer sitting between two
// draped layers in the store order renders below both of them. Label glyphs
// come from `DRAPE_GLYPHS`, a remote host, so a draped layer viewed offline
// (a local MBTiles archive with no network) renders without its text; the
// features themselves still draw. Picking on draped content is a follow-up.

type CesiumNs = typeof import("@cesium/engine");

/** The drape renders 512 px tiles, MapLibre's native vector tile size. */
export const DRAPE_TILE_SIZE = 512;

/**
 * Glyphs for symbol layers the draped styles carry. The drape's own style is
 * empty, and MapLibre refuses text without a glyph source; OpenFreeMap's is
 * already on the Tauri CSP allowlist as a basemap host.
 */
export const DRAPE_GLYPHS = "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf";

/** Longest a tile render waits for `idle` before the frame is read anyway. */
const IDLE_TIMEOUT_MS = 8000;

/** The layer kinds the drape draws. */
const DRAPED_TYPES = new Set(["vector-tiles", "pmtiles", "mbtiles"]);
/** `metadata.sourceKind` for the layers maplibre-gl-vector owns (as in layer-sync.ts). */
const VECTOR_CONTROL_SOURCE_KIND = "maplibre-gl-vector";

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function isVectorArchive(layer: GeoLibreLayer): boolean {
  return layer.metadata?.tileType !== "raster" && layer.source?.type !== "raster";
}

/**
 * Whether the globe draws `layer` through the drape: a tile-backed vector
 * kind with a source to read. Raster archives take the native imagery bridge
 * instead. ArcGIS VectorTileServer layers need their resolved sources and
 * style layers; old control-only records cannot be reconstructed here.
 */
export function isDrapedLayer(layer: GeoLibreLayer): boolean {
  if (layer.type === "arcgis") return arcgisVectorStyle(layer) !== null;
  if (!DRAPED_TYPES.has(layer.type)) return false;
  if (layer.type === "vector-tiles") {
    // maplibre-gl-vector's tiled records are control-owned: the 2D sync the
    // drape reuses never creates their DuckDB source, so they render from a
    // collection (see the plugin's vector-cesium-bridge) or not at all.
    if (
      layer.metadata?.sourceKind === VECTOR_CONTROL_SOURCE_KIND &&
      layer.metadata.externalNativeLayer === true
    )
      return false;
    return (
      Boolean(str(layer.source?.url)) ||
      (Array.isArray(layer.source?.tiles) && layer.source.tiles.length > 0)
    );
  }
  if (!isVectorArchive(layer)) return false;
  if (layer.type === "pmtiles") return Boolean(str(layer.source?.url) ?? str(layer.sourcePath));
  return Array.isArray(layer.source?.tiles) && layer.source.tiles.length > 0;
}

/**
 * `metadata` flag of a control-rendered `vector-tiles` record (an external
 * native layer, painted on the 2D map by its plugin control) whose own
 * `style` and `source.sourceLayer` describe that paint well enough for the
 * globe to draw it as a plain vector tile layer. The Overture Maps plugin sets
 * it: its control adds the PMTiles layers to MapLibre directly, which the
 * globe's control facade only records, so without this the drape's 2D sync
 * would see an ordering-only row and draw nothing.
 */
export const DRAPE_AS_VECTOR_TILES = "drapeAsVectorTiles";

/** Metadata the 2D sync reads as "a control owns this layer's native layers". */
const CONTROL_OWNED_METADATA = [
  "externalNativeLayer",
  "customLayerType",
  "nativeLayerIds",
  "nativeFillExtrusion",
  "controlOwnsPaint",
] as const;

/**
 * The record the drape's hidden map syncs for `layer`: the layer itself, or,
 * for a {@link DRAPE_AS_VECTOR_TILES} row, a copy without the control-owned
 * markers so the 2D sync builds its fill, line and circle layers from the
 * record's style. Records are memoised so an unchanged layer keeps its
 * identity across syncs, which the hidden map's diff relies on.
 */
export function drapeRecord(layer: GeoLibreLayer): GeoLibreLayer {
  if (layer.type !== "vector-tiles" || layer.metadata?.[DRAPE_AS_VECTOR_TILES] !== true)
    return layer;
  let record = drapeRecords.get(layer);
  if (!record) {
    const metadata = { ...layer.metadata };
    for (const key of CONTROL_OWNED_METADATA) delete metadata[key];
    delete metadata[DRAPE_AS_VECTOR_TILES];
    record = { ...layer, metadata };
    drapeRecords.set(layer, record);
  }
  return record;
}

const drapeRecords = new WeakMap<GeoLibreLayer, GeoLibreLayer>();

/**
 * What a change has to touch to re-render the drape: the layers' identity,
 * order, visibility, opacity, style, source, and the metadata the 2D sync
 * reads (source layers, native ids). Cesium caches the tiles it has, so any
 * of these rebuilds the imagery layer rather than restyling it in place.
 * Opacity is on the list deliberately: the hidden map bakes every draped
 * layer's opacity into one composite texture, so unlike a native imagery
 * entry it cannot be applied afterwards as the imagery layer's `alpha`.
 */
export function drapeSignature(layers: readonly GeoLibreLayer[]): string {
  return layers.map(layerSignature).join("\n");
}

/**
 * One layer's slice of the signature, memoised on the layer object: the store
 * replaces a layer record when it changes, so an unchanged record (the common
 * case, `sync()` also running on unrelated edits) costs a WeakMap lookup rather
 * than a re-serialisation of its style, source, and metadata.
 */
const layerSignatures = new WeakMap<GeoLibreLayer, string>();

function layerSignature(layer: GeoLibreLayer): string {
  let signature = layerSignatures.get(layer);
  if (signature === undefined) {
    signature = JSON.stringify([
      layer.id,
      layer.type,
      layer.visible,
      layer.opacity,
      layer.style,
      layer.source,
      layer.metadata,
      layer.sourcePath,
      layer.quickFilters,
      layer.levelFilter,
      layer.filterExpression,
      layer.timeFilter,
      layer.embedFilter,
    ]);
    layerSignatures.set(layer, signature);
  }
  return signature;
}

/** Centre of a Web Mercator tile, in degrees. */
export function tileCenter(z: number, x: number, y: number): [number, number] {
  const n = 2 ** z;
  const lng = ((x + 0.5) / n) * 360 - 180;
  const mercator = Math.PI - (2 * Math.PI * (y + 0.5)) / n;
  const lat = (Math.atan(Math.sinh(mercator)) * 180) / Math.PI;
  return [lng, lat];
}

/** The slice of a MapLibre map the drape drives (a fake stands in for tests). */
export interface DrapeMap {
  jumpTo(options: { center: [number, number]; zoom: number }): unknown;
  on(type: "error", listener: (event: { error?: Error }) => void): unknown;
  once(type: "idle" | "load", listener: () => void): unknown;
  off(type: "idle" | "load", listener: () => void): unknown;
  isStyleLoaded(): boolean | void;
  getCanvas(): HTMLCanvasElement;
  remove(): void;
}

/** What `MapLibreDrape` is built over: the map, its layer sync, and teardown. */
export interface DrapeHost {
  map: DrapeMap;
  layerSync: LayerSync;
  /** Resolves once the map's style has loaded and layers can be added. */
  ready: Promise<void>;
  dispose(): void;
}

/** Build the hidden map: a one-tile canvas with an empty style and glyphs. */
export function createDrapeHost(): DrapeHost {
  const container = document.createElement("div");
  container.setAttribute("aria-hidden", "true");
  container.setAttribute("data-geolibre-cesium-drape", "");
  Object.assign(container.style, {
    position: "fixed",
    left: "-100000px",
    top: "0",
    width: `${DRAPE_TILE_SIZE}px`,
    height: `${DRAPE_TILE_SIZE}px`,
    pointerEvents: "none",
  });
  document.body.appendChild(container);
  let map: MapLibreMap;
  try {
    map = new MapLibreMap({
      container,
      style: { version: 8, sources: {}, layers: [], glyphs: DRAPE_GLYPHS },
      interactive: false,
      attributionControl: false,
      // One CSS pixel per canvas pixel, so the canvas is exactly one tile.
      pixelRatio: 1,
      // No cross-fades: an `idle` frame must be the final frame.
      fadeDuration: 0,
      canvasContextAttributes: { preserveDrawingBuffer: true },
    });
  } catch (error) {
    // No WebGL context to spare: leave nothing behind, since the sync retries.
    container.remove();
    throw error;
  }
  const ready = new Promise<void>((resolve) => {
    if (map.isStyleLoaded()) resolve();
    else map.once("load", () => resolve());
  });
  observeDrapeErrors(map);
  return {
    map,
    layerSync: createLayerSync(map),
    ready,
    dispose() {
      map.remove();
      container.remove();
    },
  };
}

/** A tile fetch MapLibre cut short when the drape jumped to the next tile. */
export function isTransientDrapeError(error: Error | undefined): boolean {
  return /failed to fetch|abort/i.test(error?.message ?? "");
}

/**
 * Keep MapLibre's unhandled `error` events off the console: with no listener
 * it logs each one, and jumping tile to tile cancels in-flight tile fetches,
 * which surface as "Failed to fetch". Anything else is still worth a warning.
 */
export function observeDrapeErrors(map: Pick<DrapeMap, "on">): void {
  map.on("error", (event) => {
    if (!isTransientDrapeError(event.error)) console.warn("[cesium-drape]", event.error);
  });
}

async function snapshotCanvas(map: DrapeMap): Promise<DecodedTile> {
  return createImageBitmap(map.getCanvas(), CESIUM_IMAGE_BITMAP_OPTIONS);
}

/**
 * One hidden MapLibre map rendering the globe's draped layers a tile at a
 * time. Tile requests are serialised — the map has one camera — and the
 * provider it hands Cesium is rebuilt whenever the draped layers change.
 */
export class MapLibreDrape {
  private queue: Promise<unknown> = Promise.resolve();
  private inFlight = 0;
  private destroyed = false;
  private generation = 0;
  /** The generation whose layers the hidden map has applied (`-1`: none yet). */
  private synced = -1;
  private syncError: string | null = null;

  constructor(
    private readonly host: DrapeHost,
    private readonly snapshot: (map: DrapeMap) => Promise<DecodedTile> = snapshotCanvas,
  ) {}

  /** Build a drape over a real hidden map; `null` when the map cannot be created. */
  static create(): MapLibreDrape | null {
    try {
      return new MapLibreDrape(createDrapeHost());
    } catch {
      return null;
    }
  }

  /** Tiles being rendered or waiting to render, for readiness reporting. */
  get pending(): number {
    return this.inFlight;
  }

  /**
   * Whether the hidden map has applied the latest `sync()`'s layers. Until it
   * has, no tile can have been requested for them, so `pending` alone would
   * read as settled.
   */
  get ready(): boolean {
    return this.synced === this.generation;
  }

  /** Why the hidden map could not apply the latest layers, if it could not. */
  get error(): string | null {
    return this.syncError;
  }

  /** Give the drape a new layer list; bumps the generation so stale tiles are dropped. */
  sync(layers: GeoLibreLayer[]): void {
    const generation = ++this.generation;
    this.syncError = null;
    void this.host.ready.then(
      () => {
        if (this.destroyed || generation !== this.generation) return;
        try {
          this.host.layerSync.sync(layers.map(drapeRecord));
        } catch (error) {
          // A layer MapLibre rejects (a bad filter or paint expression from a
          // hand-authored project) is reported like any other layer error
          // rather than left as an unhandled rejection.
          this.syncError = error instanceof Error ? error.message : String(error);
          console.warn("[cesium-drape]", error);
        }
        this.synced = generation;
      },
      (error) => {
        if (this.destroyed || generation !== this.generation) return;
        this.syncError = error instanceof Error ? error.message : String(error);
        this.synced = generation;
      },
    );
  }

  /**
   * Render one tile. Serialised behind every earlier request; resolves `null`
   * when the drape was destroyed or re-synced before this tile's turn came,
   * so a stale frame never reaches the globe.
   */
  requestTile(x: number, y: number, z: number, signal?: AbortSignal): Promise<DecodedTile | null> {
    const generation = this.generation;
    this.inFlight++;
    const run = async (): Promise<DecodedTile | null> => {
      try {
        if (this.destroyed || signal?.aborted || generation !== this.generation) return null;
        await this.host.ready;
        if (this.destroyed || signal?.aborted || generation !== this.generation) return null;
        const { map } = this.host;
        // An abort (the provider was replaced or destroyed) ends the wait at
        // once: tiles render one after another, so a stale tile that kept
        // waiting for `idle` would hold up the next provider's first tile.
        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            map.off("idle", done);
            signal?.removeEventListener("abort", done);
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(done, IDLE_TIMEOUT_MS);
          map.once("idle", done);
          signal?.addEventListener("abort", done, { once: true });
          map.jumpTo({ center: tileCenter(z, x, y), zoom: z });
        });
        if (this.destroyed || signal?.aborted || generation !== this.generation) return null;
        return await this.snapshot(map);
      } finally {
        this.inFlight--;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** A Cesium imagery provider whose tiles this drape renders. */
  createProvider(Cesium: CesiumNs): ProtocolImageryProvider {
    return new ProtocolImageryProvider(Cesium, {
      template: `geolibre-drape://${this.generation}/{z}/{x}/{y}`,
      tileWidth: DRAPE_TILE_SIZE,
      tileHeight: DRAPE_TILE_SIZE,
      // MapLibre's vector tiles stop at the source's maxzoom; past it the
      // drape still renders (over-zoomed), so no cap is needed here.
      maxConcurrentRequests: 4,
      loadImage: (url, signal) => {
        const [z, x, y] = url
          .slice(url.indexOf("//") + 2)
          .split("/")
          .slice(1)
          .map(Number);
        return this.requestTile(x, y, z, signal);
      },
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.generation++;
    this.host.dispose();
  }
}

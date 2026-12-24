/**
 * Runtime elevation provider resolver for terrain-dependent Quick Analysis
 * tools (Viewshed and Line of Sight, issue #4166).
 *
 * Lightweight settings types, normalization, validation, and error helpers
 * live in `./quick-analysis-dem-settings` so boot-path modules do not pull
 * `@geolibre/processing` or `@geolibre/map/headless` into the initial bundle.
 */

import { isWmtsLayerConfig, useAppStore, type GeoLibreLayer } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { CogDemSourceRegistration, registerCogDemSource } from "@geolibre/map/headless";
import {
  createTileTerrainProvider,
  createWmtsLayerTerrainProvider,
  type TerrainElevationProvider,
  type TerrainTileBytesFetcher,
} from "@geolibre/processing/terrain-source";
import { TERRARIUM_TILE_URL } from "@geolibre/processing/terrain-viewshed";
import { fileBaseName } from "./file-io/paths";
import { isTauri } from "./is-tauri";
import { fetchableUrl } from "./url-utils";
import {
  firstLayerTileUrl,
  getSessionDemCogFile,
  hasWmtsTilePlaceholders,
  hasXyzTilePlaceholders,
  onSessionDemCogFileChange,
  QuickAnalysisDemError,
  type QuickAnalysisDemSettings,
} from "./quick-analysis-dem-settings";

export * from "./quick-analysis-dem-settings";

const HTTP_URL_PATTERN = /^https?:\/\//i;

// --- Cached COG DEM reader --------------------------------------------------

interface CachedCogEntry {
  key: string;
  registration: CogDemSourceRegistration;
  activeLeases: number;
  activeReads: number;
  retired: boolean;
  disposed: boolean;
}

interface InflightCogOpen {
  promise: Promise<CachedCogEntry>;
  waiters: number;
}

let cachedCog: CachedCogEntry | null = null;
let cogCacheGeneration = 0;
const inflightCogOpens = new Map<string, InflightCogOpen>();
const fileIdentity = new WeakMap<Blob, number>();
let nextFileId = 1;

function blobCacheId(blob: Blob): number {
  let id = fileIdentity.get(blob);
  if (id === undefined) {
    id = nextFileId++;
    fileIdentity.set(blob, id);
  }
  return id;
}

function disposeEntryIfIdle(entry: CachedCogEntry): void {
  if (entry.retired && entry.activeLeases === 0 && entry.activeReads === 0 && !entry.disposed) {
    entry.disposed = true;
    entry.registration.dispose();
  }
}

function retireCogEntry(entry: CachedCogEntry | null): void {
  if (!entry) return;
  entry.retired = true;
  disposeEntryIfIdle(entry);
}

/** Release any cached COG DEM reader held for Quick Analysis (deferring disposal while reads are active). */
export function clearQuickAnalysisDemCache(): void {
  cogCacheGeneration += 1;
  const previous = cachedCog;
  cachedCog = null;
  retireCogEntry(previous);
}

onSessionDemCogFileChange(clearQuickAnalysisDemCache);

async function defaultOpenCogDem(
  source: string | Blob,
  band?: number,
): Promise<CogDemSourceRegistration> {
  const { registerCogDemSource: open } = await import("@geolibre/map/headless");
  return open(source, band);
}

async function defaultFetchWmtsBytes(
  url: string,
  signal: AbortSignal,
): Promise<ArrayBuffer | null> {
  const { fetchWmtsTileBytes } = await import("@geolibre/map/headless");
  return fetchWmtsTileBytes(url, signal);
}

async function getOrOpenCogEntry(
  source: string | Blob,
  band: number,
  openCogDem: typeof registerCogDemSource,
): Promise<CachedCogEntry> {
  const key =
    typeof source === "string"
      ? `url:${source}|band:${band}`
      : `blob:${blobCacheId(source)}|band:${band}`;
  if (cachedCog && cachedCog.key === key && !cachedCog.retired && !cachedCog.disposed) {
    cachedCog.activeLeases += 1;
    return cachedCog;
  }
  const existingOpen = inflightCogOpens.get(key);
  if (existingOpen) {
    existingOpen.waiters += 1;
    return existingOpen.promise;
  }
  const generation = cogCacheGeneration;
  const inflight: InflightCogOpen = {
    waiters: 1,
    promise: Promise.resolve() as unknown as Promise<CachedCogEntry>,
  };
  inflight.promise = (async (): Promise<CachedCogEntry> => {
    let registration: CogDemSourceRegistration;
    try {
      registration = await openCogDem(source, band);
    } catch (error) {
      if (inflightCogOpens.get(key) === inflight) {
        inflightCogOpens.delete(key);
      }
      const detail = error instanceof Error ? error.message.trim() : "";
      throw new QuickAnalysisDemError(
        "cog-open-failed",
        detail
          ? `Could not open the configured COG DEM: ${detail}`
          : "Could not open the configured COG DEM.",
        detail || undefined,
      );
    }
    if (inflightCogOpens.get(key) === inflight) {
      inflightCogOpens.delete(key);
    }
    const entry: CachedCogEntry = {
      key,
      registration,
      activeLeases: inflight.waiters,
      activeReads: 0,
      retired: false,
      disposed: false,
    };
    if (generation !== cogCacheGeneration) {
      // Cache was cleared or superseded while this open was in flight; let the
      // waiting callers read from it safely and dispose it once their leases release.
      entry.retired = true;
      return entry;
    }
    const previous = cachedCog;
    cachedCog = entry;
    cogCacheGeneration += 1;
    retireCogEntry(previous);
    return entry;
  })();
  inflightCogOpens.set(key, inflight);
  return inflight.promise;
}

function cogEntryProvider(
  entry: CachedCogEntry,
  identifier: string,
  urlTemplate: string,
): TerrainElevationProvider {
  let released = false;
  return {
    tileSize: 256,
    maxZoom: 22,
    metadata: { identifier, urlTemplate },
    fetchTile: async (z, x, y, signal) => {
      if (signal?.aborted || entry.disposed) return null;
      if (!entry.registration.readElevationTile) return null;
      entry.activeReads += 1;
      try {
        const values = await entry.registration.readElevationTile(z, x, y);
        return { width: 256, height: 256, values };
      } finally {
        entry.activeReads -= 1;
        disposeEntryIfIdle(entry);
      }
    },
    dispose: () => {
      if (released) return;
      released = true;
      entry.activeLeases = Math.max(0, entry.activeLeases - 1);
      disposeEntryIfIdle(entry);
    },
  };
}

/** Minimal map-engine slice needed to reuse the active 3D terrain source. */
export type QuickAnalysisTerrainEngine = Pick<
  MapEngine,
  | "hasCustomTerrainSource"
  | "getTerrainCogSource"
  | "getTerrainCogSourceName"
  | "readTerrainDemTile"
>;

export interface ResolveQuickAnalysisDemOptions {
  settings: QuickAnalysisDemSettings;
  mapController?: QuickAnalysisTerrainEngine | null;
  layers?: readonly GeoLibreLayer[];
  projectTerrainSource?: string;
  sessionCogFile?: File | null;
  /** Test seam for opening COG DEMs without network/geotiff I/O. */
  openCogDem?: typeof registerCogDemSource;
  /** Test seam for resolving a desktop filesystem path to an asset URL or Blob. */
  resolveLocalFile?: (path: string) => Promise<string | Blob>;
  /** Test seam for fetching WMTS tile bytes. */
  fetchWmtsBytes?: TerrainTileBytesFetcher;
}

async function defaultResolveLocalFile(path: string): Promise<string | Blob> {
  if (!isTauri()) {
    throw new QuickAnalysisDemError(
      "missing-cog",
      "The configured local COG path is only available in the desktop app.",
    );
  }
  const { readRasterFileAtPath } = await import("./file-io/raster-photo-files");
  return readRasterFileAtPath(path);
}

function defaultGlobalProvider(): TerrainElevationProvider {
  return createTileTerrainProvider({
    tileUrl: TERRARIUM_TILE_URL,
    encoding: "terrarium",
    tileSize: 256,
    maxZoom: 15,
    missingTileValue: "zero",
    identifier: "terrarium",
  });
}

/**
 * Resolve the configured Quick Analysis DEM source into a
 * {@link TerrainElevationProvider} usable by both Viewshed and Line of Sight.
 */
export async function resolveQuickAnalysisDemProvider(
  options: ResolveQuickAnalysisDemOptions,
): Promise<TerrainElevationProvider> {
  const {
    settings,
    mapController = null,
    layers = useAppStore.getState().layers,
    projectTerrainSource = useAppStore.getState().preferences.map.terrainSource,
    sessionCogFile = getSessionDemCogFile(),
    openCogDem = defaultOpenCogDem,
    resolveLocalFile = defaultResolveLocalFile,
    fetchWmtsBytes = defaultFetchWmtsBytes,
  } = options;

  switch (settings.mode) {
    case "default":
      return defaultGlobalProvider();

    case "terrain3d": {
      if (mapController?.hasCustomTerrainSource()) {
        const label =
          mapController.getTerrainCogSource() ??
          mapController.getTerrainCogSourceName?.() ??
          "3D terrain COG";
        if (typeof mapController.readTerrainDemTile === "function") {
          const readTile = mapController.readTerrainDemTile.bind(mapController);
          return {
            tileSize: 256,
            maxZoom: 22,
            metadata: { identifier: "terrain3d", urlTemplate: label },
            fetchTile: async (z, x, y, signal) => {
              if (signal?.aborted) return null;
              const values = await readTile(z, x, y);
              return values ? { width: 256, height: 256, values } : null;
            },
          };
        }
        const url = mapController.getTerrainCogSource();
        if (url) {
          const entry = await getOrOpenCogEntry(url, 1, openCogDem);
          return cogEntryProvider(entry, "terrain3d", url);
        }
      }
      if (projectTerrainSource && HTTP_URL_PATTERN.test(projectTerrainSource.trim())) {
        const trimmed = projectTerrainSource.trim();
        const entry = await getOrOpenCogEntry(trimmed, 1, openCogDem);
        return cogEntryProvider(entry, "terrain3d", trimmed);
      }
      return defaultGlobalProvider();
    }

    case "layer": {
      if (!settings.layerId.trim()) {
        throw new QuickAnalysisDemError(
          "missing-layer",
          "Select an elevation layer in Settings -> Terrain / Analysis.",
        );
      }
      const layer = layers.find((entry) => entry.id === settings.layerId);
      if (!layer) {
        throw new QuickAnalysisDemError(
          "layer-not-found",
          "The configured DEM layer is not in the current project.",
        );
      }
      if (layer.type === "wmts") {
        if (isWmtsLayerConfig(layer.source.wmts)) {
          return createWmtsLayerTerrainProvider({
            config: layer.source.wmts,
            encoding: settings.layerEncoding,
            fetchBytes: fetchWmtsBytes,
            identifier: "layer-wmts",
            urlTemplate: layer.source.wmts.tileUrlTemplate,
          });
        }
        const tileUrl = firstLayerTileUrl(layer);
        if (tileUrl) {
          return createTileTerrainProvider({
            tileUrl,
            encoding: settings.layerEncoding,
            tileSize: layer.source.tileSize === 512 ? 512 : 256,
            maxZoom: typeof layer.source.maxzoom === "number" ? layer.source.maxzoom : 15,
            identifier: "layer-wmts",
            fetchBytes: fetchWmtsBytes,
          });
        }
        throw new QuickAnalysisDemError(
          "layer-unsupported",
          "The selected WMTS layer has no readable tile endpoint.",
        );
      }
      if (
        layer.type === "xyz" ||
        ((layer.type === "cog" || layer.type === "raster") && firstLayerTileUrl(layer))
      ) {
        const tileUrl = firstLayerTileUrl(layer);
        if (!tileUrl) {
          throw new QuickAnalysisDemError(
            "layer-unsupported",
            "The selected tile layer has no readable tile URL template.",
          );
        }
        return createTileTerrainProvider({
          tileUrl,
          encoding: settings.layerEncoding,
          tileSize: layer.source.tileSize === 512 ? 512 : 256,
          maxZoom: typeof layer.source.maxzoom === "number" ? layer.source.maxzoom : 15,
          identifier: "layer-xyz",
          fetchBytes: fetchWmtsBytes,
        });
      }
      if (layer.type === "cog" || layer.type === "raster") {
        const src = layer.source as Record<string, unknown>;
        const exportUrl = fetchableUrl(layer.metadata.localBytesUrl) ?? fetchableUrl(src.url);
        let source: string | Blob | null = exportUrl;
        if (!source && typeof layer.sourcePath === "string" && layer.sourcePath.trim()) {
          source = await resolveLocalFile(layer.sourcePath.trim());
        }
        if (!source) {
          throw new QuickAnalysisDemError(
            "layer-unsupported",
            "The selected raster layer has no readable GeoTIFF source.",
          );
        }
        const entry = await getOrOpenCogEntry(source, settings.band, openCogDem);
        const provenanceLabel =
          (typeof layer.source.url === "string" && HTTP_URL_PATTERN.test(layer.source.url)
            ? layer.source.url
            : null) ??
          (typeof layer.sourcePath === "string" && layer.sourcePath.trim()
            ? fileBaseName(layer.sourcePath.trim())
            : null) ??
          layer.name;
        return cogEntryProvider(entry, "layer-cog", provenanceLabel);
      }
      throw new QuickAnalysisDemError(
        "layer-unsupported",
        "The selected layer cannot be used as an elevation source.",
      );
    }

    case "cog": {
      const url = settings.cogUrl.trim();
      if (sessionCogFile) {
        const entry = await getOrOpenCogEntry(sessionCogFile, settings.band, openCogDem);
        return cogEntryProvider(
          entry,
          "cog",
          settings.cogLocalName || sessionCogFile.name || "local-cog",
        );
      }
      if (settings.cogLocalPath.trim()) {
        const localSource = await resolveLocalFile(settings.cogLocalPath.trim());
        const entry = await getOrOpenCogEntry(localSource, settings.band, openCogDem);
        return cogEntryProvider(
          entry,
          "cog",
          settings.cogLocalName || fileBaseName(settings.cogLocalPath.trim()),
        );
      }
      if (url && HTTP_URL_PATTERN.test(url)) {
        const entry = await getOrOpenCogEntry(url, settings.band, openCogDem);
        return cogEntryProvider(entry, "cog", url);
      }
      throw new QuickAnalysisDemError(
        "missing-cog",
        "Configure a remote COG URL or choose a local COG file in Settings -> Terrain / Analysis.",
      );
    }

    case "xyz": {
      const url = settings.xyzUrlTemplate.trim();
      if (!HTTP_URL_PATTERN.test(url) || !hasXyzTilePlaceholders(url)) {
        throw new QuickAnalysisDemError(
          "invalid-xyz",
          "Enter a valid XYZ elevation tile URL template with {z}, {x}, and {y}.",
        );
      }
      return createTileTerrainProvider({
        tileUrl: url,
        encoding: settings.xyzEncoding,
        tileSize: settings.xyzTileSize,
        maxZoom: settings.xyzMaxZoom,
        identifier: settings.xyzEncoding,
        fetchBytes: fetchWmtsBytes,
      });
    }

    case "wmts": {
      const url = settings.wmtsUrlTemplate.trim();
      if (!HTTP_URL_PATTERN.test(url) || !hasWmtsTilePlaceholders(url)) {
        throw new QuickAnalysisDemError(
          "invalid-wmts",
          "Enter a valid WMTS elevation tile URL template with {TileMatrix}, {TileCol}, and {TileRow}.",
        );
      }
      return createTileTerrainProvider({
        tileUrl: url,
        encoding: settings.wmtsEncoding,
        tileSize: settings.wmtsTileSize,
        maxZoom: settings.wmtsMaxZoom,
        identifier: "wmts",
        fetchBytes: fetchWmtsBytes,
      });
    }
  }
}

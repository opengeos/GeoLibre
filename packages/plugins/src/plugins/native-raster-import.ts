import {
  DEFAULT_LAYER_STYLE,
  shouldZoomToNewLayers,
  useAppStore,
  installCogTilerDatumShift,
} from "@geolibre/core";
import type { GeoLibreAppAPI } from "../types";
import type { addRasterToMap, LocalRasterFileReader } from "./maplibre-raster";
import {
  isLocalScopeDeniedError,
  markRasterLayersDeferred,
  RASTER_SOURCE_KIND,
} from "./raster-layer-sync";
import { embeddedRasterFile, MAX_EMBEDDED_RASTER_BYTES } from "./raster-project-data";

/** Keep a browser file readable until its store layer is removed or replaced. */
function retainFile(id: string, url: string): void {
  const unsubscribe = useAppStore.subscribe((state, previous) => {
    if (state.layers === previous.layers) return;
    const layer = state.layers.find((entry) => entry.id === id);
    if (layer?.metadata.localBytesUrl === url || layer?.source.url === url) return;
    unsubscribe();
    URL.revokeObjectURL(url);
  });
}

/**
 * Import a GeoTIFF/COG through the store on a renderer that draws `cog`
 * records natively (the ArcGIS view, the Cesium globe), instead of mounting
 * maplibre-gl-raster's control, which renders through a MapLibre custom layer
 * those renderers do not have. Only the header is read here, for the band
 * count, palette and bounds; the engine owns the tiles.
 */
export async function addNativeRaster(
  app: GeoLibreAppAPI,
  source: string | File,
  options: Parameters<typeof addRasterToMap>[2] = {},
): Promise<string> {
  const tiler = await import("cog-tiler-wasm");
  installCogTilerDatumShift(tiler);
  const { openCog } = tiler;
  const cog = await openCog(source);
  const bandCount = cog.levels[0]?.bands ?? 1;
  options.signal?.throwIfAborted();
  const id = options.id ?? crypto.randomUUID();
  const file = typeof source !== "string";
  const local = file || !!options.localPath;
  const url = file ? URL.createObjectURL(source) : source;
  const state = {
    mode: bandCount >= 3 ? "rgb" : "single",
    bands: bandCount >= 3 ? (options.defaults?.rgbBands ?? [1, 2, 3]) : [1],
    colormap: cog.hasPalette ? "palette" : (options.defaults?.colormap ?? "viridis"),
    ...options.state,
  };
  useAppStore.getState().addLayer(
    {
      id,
      name: options.name || (file ? source.name : source.split("/").pop()?.split("?")[0]) || "COG",
      type: "cog",
      source: { type: "raster", ...(!local ? { url } : {}) },
      sourcePath: file ? source.name : (options.localPath ?? source),
      visible: options.state?.visible ?? true,
      opacity: options.state?.opacity ?? 1,
      style: { ...DEFAULT_LAYER_STYLE },
      metadata: {
        ...(options.metadata ?? {}),
        sourceKind: RASTER_SOURCE_KIND,
        externalNativeLayer: true,
        customLayerType: "raster",
        rasterSource: local ? "file" : "url",
        rasterState: state,
        bandCount,
        bounds: cog.boundsLonLat,
        ...(local ? { localBytesUrl: url } : {}),
        ...(options.localPath ? { localFilePath: options.localPath } : {}),
      },
    },
    options.beforeId,
  );
  if (file) retainFile(id, url);
  if ((options.zoomTo ?? shouldZoomToNewLayers()) && cog.boundsLonLat.length === 4)
    app.fitBounds?.(cog.boundsLonLat as [number, number, number, number]);
  return id;
}

/**
 * Restore embedded GeoTIFFs and desktop file references without mounting the
 * MapLibre raster control (see {@link addNativeRaster}).
 *
 * @param reader - The host's local-path reader; `null` in the browser.
 * @returns The names of local rasters whose data could not be reloaded: no
 *   recorded path, no reader, or a read that failed (GeoLibre#3120).
 */
export async function restoreNativeRasterFiles(
  reader: LocalRasterFileReader | null,
  skipPaths?: ReadonlySet<string>,
  onlyPaths?: ReadonlySet<string>,
  onScopeDenied?: (paths: string[]) => void,
): Promise<string[]> {
  const unrestorable: string[] = [];
  const scopeDeniedEntries: Array<{ layerId: string; path: string }> = [];
  const generation = useAppStore.getState().projectGeneration;
  let remainingEmbeddedBytes = MAX_EMBEDDED_RASTER_BYTES;
  for (const layer of useAppStore.getState().layers) {
    const path = layer.metadata.localFilePath;
    if (
      layer.type !== "cog" ||
      layer.metadata.rasterSource !== "file" ||
      layer.source.url ||
      layer.metadata.localBytesUrl
    )
      continue;
    if (onlyPaths && (typeof path !== "string" || !onlyPaths.has(path))) continue;
    // An earlier iteration's read may have let the user replace the project.
    const current = () =>
      useAppStore.getState().layers.find((candidate) => candidate.id === layer.id) === layer;
    if (!current()) continue;
    const embedded = embeddedRasterFile(layer, remainingEmbeddedBytes);
    if (embedded) {
      const url = URL.createObjectURL(embedded);
      useAppStore.getState().updateLayer(layer.id, {
        metadata: { ...layer.metadata, localBytesUrl: url },
      });
      retainFile(layer.id, url);
      remainingEmbeddedBytes -= embedded.size;
      continue;
    }
    if (skipPaths && typeof path === "string" && skipPaths.has(path)) continue;
    if (!reader || typeof path !== "string" || !path) {
      if (current()) unrestorable.push(layer.name);
      continue;
    }
    try {
      const source = await reader(path);
      if (!current()) continue;
      const url = typeof source === "string" ? source : URL.createObjectURL(source);
      useAppStore.getState().updateLayer(layer.id, {
        metadata: { ...layer.metadata, localBytesUrl: url },
      });
      if (typeof source !== "string") retainFile(layer.id, url);
    } catch (error) {
      console.warn(`[GeoLibre] Could not reopen raster ${layer.name}`, error);
      if (current() && isLocalScopeDeniedError(error)) {
        markRasterLayersDeferred([layer.id]);
        scopeDeniedEntries.push({ layerId: layer.id, path });
        continue;
      }
      // Not for a layer the user removed (or a project they replaced) while
      // the read was pending: the warning would describe the wrong project.
      if (current()) unrestorable.push(layer.name);
    }
  }
  if (scopeDeniedEntries.length > 0 && useAppStore.getState().projectGeneration === generation) {
    // Only report paths still needed by a live layer (skipping layers deleted
    // by the user while later COG reads were in flight).
    const liveLayers = useAppStore.getState().layers;
    const activePaths = Array.from(
      new Set(
        scopeDeniedEntries
          .filter(({ layerId, path }) =>
            liveLayers.some(
              (candidate) => candidate.id === layerId && candidate.metadata.localFilePath === path,
            ),
          )
          .map(({ path }) => path),
      ),
    );
    if (activePaths.length > 0) {
      onScopeDenied?.(activePaths);
    }
  }
  // A project opened while a read was pending is not the one these names
  // came from, so report nothing rather than describe the wrong project.
  return useAppStore.getState().projectGeneration === generation ? unrestorable : [];
}

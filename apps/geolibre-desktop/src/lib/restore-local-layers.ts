import {
  hasPathTraversal,
  isAttributeTableLayer,
  runQuietly,
  useAppStore,
  type GeoLibreLayer,
} from "@geolibre/core";
import type { FeatureCollection } from "geojson";
import i18next from "i18next";
import { localFileSourceLayer } from "./local-file-source";
import { notify } from "./notify";
import { readTableLayerFeatures } from "./qgis-form-tables";
import {
  findLoadedEntry,
  isAbsoluteLocalPath,
  isLoadedVectorLayer,
  isRestorableVectorPath,
  isTauri,
  loadDroppedVectorPaths,
} from "./tauri-io";

/** Layers that read the same table of the same file, restored by one read. */
interface RestoreGroup {
  path: string;
  /** Table name inside the file, or "" for its first layer. */
  sourceLayer: string;
  layers: GeoLibreLayer[];
}

/**
 * Detects a plain GeoJSON layer saved as a re-readable local-file reference
 * (its `geojson` was stripped on save, leaving only the absolute `sourcePath`),
 * so its features must be reloaded from disk on reopen. Excludes Add Vector
 * Layer control layers (restored by `restoreVectorLayers`) and other
 * external-native/plugin layers, and any non-local `sourcePath`.
 *
 * @param layer - A store layer.
 * @returns True when the layer needs its features re-read from `sourcePath`.
 */
function needsLocalFileReload(layer: GeoLibreLayer): boolean {
  return (
    layer.type === "geojson" &&
    !layer.geojson &&
    layer.metadata.localFileReloadable === true &&
    typeof layer.sourcePath === "string" &&
    isAbsoluteLocalPath(layer.sourcePath) &&
    // Reject a crafted project's `..` traversal or a non-vector extension
    // before re-reading off disk (mirrors restoreVectorLayers' guard).
    !hasPathTraversal(layer.sourcePath) &&
    isRestorableVectorPath(layer.sourcePath) &&
    layer.metadata.externalNativeLayer !== true &&
    layer.metadata.sourceKind == null
  );
}

export interface RestoreLocalFileLayersOptions {
  /** Local paths awaiting user folder re-authorization; leave those layers intact in the store. */
  skipPaths?: ReadonlySet<string>;
  /** When set, restore only layers whose `sourcePath` is in this set (e.g. newly authorized paths). */
  onlyPaths?: ReadonlySet<string>;
}

/**
 * Return the subset of `layers` that still need their features reloaded from
 * disk, honoring optional `skipPaths` and `onlyPaths` filters. Because
 * `needsLocalFileReload` requires `!layer.geojson`, already-restored layers are
 * naturally excluded on repeat calls.
 */
export function selectLocalFileLayersToReload(
  layers: readonly GeoLibreLayer[],
  options?: RestoreLocalFileLayersOptions,
): GeoLibreLayer[] {
  const skipPaths = options?.skipPaths;
  const onlyPaths = options?.onlyPaths;
  return layers.filter((layer) => {
    if (!needsLocalFileReload(layer)) return false;
    const path = layer.sourcePath as string;
    if (skipPaths?.has(path)) return false;
    if (onlyPaths && !onlyPaths.has(path)) return false;
    return true;
  });
}

/**
 * Re-reads desktop local-file GeoJSON layers (drag-dropped or Add Data imports)
 * from their absolute `sourcePath` when a project is reopened, repopulating the
 * `geojson` that was stripped on save. That is part of opening the project, not
 * an edit. Each source file is read once; a layer whose file can no longer be
 * read (moved or deleted) is removed with a console notice. A no-op off the
 * desktop host (the web cannot read a filesystem path).
 */
export async function restoreLocalFileLayers(
  options?: RestoreLocalFileLayersOptions,
): Promise<void> {
  if (!isTauri()) return;
  const pending = selectLocalFileLayersToReload(useAppStore.getState().layers, options);
  if (pending.length === 0) return;

  // Group by path so a multi-layer file (or repeated path) is read only once.
  // A layer that names the table it reads (`metadata.sourceLayer`, set by the
  // QGIS importer for a GeoPackage) is grouped per table instead, since the
  // reader returns one table per call.
  const groups = new Map<string, RestoreGroup>();
  for (const layer of pending) {
    const path = layer.sourcePath as string;
    const sourceLayer = localFileSourceLayer(layer);
    const key = `${path}\u0000${sourceLayer}`;
    const group = groups.get(key);
    if (group) group.layers.push(layer);
    else groups.set(key, { path, sourceLayer, layers: [layer] });
  }

  // Files load in parallel, but the tables of one file one at a time: when
  // the native reader is unavailable each read pulls the whole file into
  // memory, and a GeoPackage with many layers would otherwise hold a copy per
  // table at once.
  const byFile = new Map<string, RestoreGroup[]>();
  for (const group of groups.values()) {
    const list = byFile.get(group.path);
    if (list) list.push(group);
    else byFile.set(group.path, [group]);
  }
  const restoreGroup = async ({ path, sourceLayer, layers }: RestoreGroup): Promise<void> => {
    try {
      // A table has no geometry for the vector readers to find, so its rows
      // are read straight from the GeoPackage.
      const tables = layers.filter(isAttributeTableLayer);
      if (tables.length > 0) {
        const { geojson, truncated } = await readTableLayerFeatures(path, sourceLayer);
        for (const layer of tables) {
          if (!isStillWaiting(layer.id, path, sourceLayer)) continue;
          runQuietly(() => useAppStore.getState().updateLayer(layer.id, { geojson }));
          // A list cut short looks complete in the attribute table and in the
          // dropdowns that read it, so say that it is not.
          if (truncated) {
            notify.warning(
              i18next.t("notifications.tableLayerTruncated", {
                layer: layer.name,
                count: geojson.features.length,
              }),
              { durationMs: null, dedupeKey: `table-layer-truncated:${layer.id}` },
            );
          }
        }
        layers = layers.filter((layer) => !isAttributeTableLayer(layer));
        if (layers.length === 0) return;
      }
      const result = await matchLocalVectorFeatures(path, layers, sourceLayer);
      if (!result) {
        dropLayers(stillWaiting(layers, path, sourceLayer), path);
        return;
      }
      const { features, guessed } = result;
      warnAboutGuesses(stillWaiting(guessed, path, sourceLayer), path);
      for (const layer of layers) {
        // The layer may have changed while the file was being read: removed,
        // or detached from the file by a capture that now owns its features.
        // Committing the read would overwrite that newer state.
        if (!isStillWaiting(layer.id, path, sourceLayer)) continue;
        const geojson = features.get(layer.id);
        runQuietly(() => useAppStore.getState().updateLayer(layer.id, { geojson }));
      }
    } catch (error) {
      console.warn(`[GeoLibre] Could not reload local layer(s) from "${path}".`, error);
      dropLayers(stillWaiting(layers, path, sourceLayer), path);
    }
  };
  await Promise.all(
    Array.from(byFile.values(), async (fileGroups) => {
      for (const group of fileGroups) await restoreGroup(group);
    }),
  );
}

/**
 * Reads the features of one or more layers that share a local vector file,
 * with the same loader and entry matching a reopened project uses.
 *
 * @param path - Absolute path of the file.
 * @param layers - Layers that read this file; each is matched to one entry.
 * @param sourceLayer - Table to read from a multi-layer file, or "" for its
 *   first layer.
 * @returns Each layer's features by layer id, or null when the file holds no
 *   vector layer.
 * @throws When the file cannot be read.
 */
export async function readLocalVectorFeatures(
  path: string,
  layers: Pick<GeoLibreLayer, "id" | "name" | "metadata">[],
  sourceLayer = "",
): Promise<Map<string, FeatureCollection> | null> {
  const result = await matchLocalVectorFeatures(path, layers, sourceLayer);
  if (!result) return null;
  warnAboutGuesses(result.guessed, path);
  return result.features;
}

/** {@link readLocalVectorFeatures}, with the layers that no entry clearly matched. */
async function matchLocalVectorFeatures<T extends Pick<GeoLibreLayer, "id" | "name" | "metadata">>(
  path: string,
  layers: T[],
  sourceLayer: string,
): Promise<{ features: Map<string, FeatureCollection>; guessed: T[] } | null> {
  // A KMZ/KML file can yield image overlays alongside its vector layers;
  // only the vector entries carry the `geojson` these layers reload. Skip
  // the KML `<Model>` (COLLADA→GLB) conversion — including any remote-mesh
  // fetch — since the models are discarded by the filter below anyway.
  const loaded = (
    await loadDroppedVectorPaths([path], {
      skipModels: true,
      ...(sourceLayer ? { layer: sourceLayer } : {}),
    })
  ).filter(isLoadedVectorLayer);
  if (loaded.length === 0) return null;
  const features = new Map<string, FeatureCollection>();
  const guessed: T[] = [];
  for (const layer of layers) {
    // Match the entry the layer came from, then fall back to the first one of
    // its name, then to the first one: without features, the layer would go.
    const match = findLoadedEntry(loaded, layer);
    if (!match) {
      guessed.push(layer);
      console.warn(
        `[GeoLibre] Could not match layer "${layer.name}" to one layer in "${path}"; using the first of that name, or else the first. (Editing the file or renaming its layers can break this match.)`,
      );
    }
    const guess = loaded.find((entry) => entry.name === layer.name) ?? loaded[0];
    features.set(layer.id, (match ?? guess).data);
  }
  return { features, guessed };
}

/** Tells the user which layers got features that may be another layer's. */
function warnAboutGuesses(layers: Pick<GeoLibreLayer, "name">[], path: string): void {
  if (layers.length === 0) return;
  notify.warning(
    i18next.t("notifications.localLayersGuessed", {
      count: layers.length,
      layers: layers.map(({ name }) => name).join(", "),
      path,
    }),
    { durationMs: null, dedupeKey: `local-layers-guessed:${path}` },
  );
}

/**
 * Whether a layer is still the one a read was started for: present, still
 * without features, and still pointing at that table of that file. A layer
 * can be removed, replaced by another project's, or detached from its file by
 * a capture while the read is in flight, and none of those may be overwritten
 * or dropped by its result.
 */
function isStillWaiting(layerId: string, path: string, sourceLayer: string): boolean {
  const current = useAppStore.getState().layers.find((entry) => entry.id === layerId);
  return (
    current !== undefined &&
    needsLocalFileReload(current) &&
    current.sourcePath === path &&
    localFileSourceLayer(current) === sourceLayer
  );
}

function stillWaiting(layers: GeoLibreLayer[], path: string, sourceLayer: string): GeoLibreLayer[] {
  return layers.filter((layer) => isStillWaiting(layer.id, path, sourceLayer));
}

function dropLayers(layers: GeoLibreLayer[], path: string): void {
  if (layers.length === 0) return;
  for (const layer of layers) {
    console.info(
      `[GeoLibre] Layer "${layer.name}" could not be re-read from "${path}"; removing it.`,
    );
    useAppStore.getState().removeLayer(layer.id);
  }
  // Otherwise the layers just vanish from the reopened project.
  notify.warning(i18next.t("notifications.localLayersDropped", { count: layers.length, path }), {
    durationMs: null,
    dedupeKey: `local-layers-dropped:${path}`,
  });
}

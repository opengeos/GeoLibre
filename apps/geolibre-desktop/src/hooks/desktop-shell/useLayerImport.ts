import {
  deleteVectorDataset,
  hasSimpleStyleProperties,
  initialLayerStyle,
  pinVectorDataset,
  shouldZoomToNewLayers,
  detectNonGeographicCoordinates,
  unionLonLatExtents,
  unpinVectorDataset,
  useAppStore,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { getLayerBounds } from "@geolibre/map";
import { addRasterToMap } from "@geolibre/plugins/maplibre-raster";
import { isRecoverableNonTiledRasterError } from "@geolibre/plugins/non-tiled-raster-error";
import { setKmlFileImportHandler } from "@geolibre/plugins/maplibre-vector";
import { TIME_SLIDER_PLUGIN_ID } from "@geolibre/plugins/plugin-ids";
import type { TFunction } from "i18next";
import { type Dispatch, type RefObject, type SetStateAction, useCallback, useEffect } from "react";
import type { GeotaggedPhotoResult } from "../../lib/geotagged-photos";
import { groupKmlLayersBySourceFile } from "../../lib/kml-file-group";
import { buildKmlModelLayer } from "../../lib/kml-model-layer";
import { computeSmartAutoCartography } from "../../lib/smart-auto-cartography";
import { useSmartDropCardStore } from "../../lib/smart-drop-card-store";
import { unregisterLoadedKmlSuperOverlays } from "../../lib/file-io/loaded-layer";
import {
  isLoadedImageOverlay,
  isLoadedKmlSuperOverlay,
  isLoadedModel,
  isLoadedVectorLayer,
  isRasterFileName,
  loadDroppedRasterPaths,
  loadDroppedVectorFiles,
  loadDroppedVectorPaths,
  type DroppedRaster,
} from "../../lib/tauri-io";
import {
  attachCrsTransformMetadata,
  confirmRasterCrsBeforePlace,
  consumePendingRasterCrsTransform,
  rememberPendingRasterCrsTransform,
} from "../../lib/raster-crs-guard";
import { createAppAPI, usePluginRegistry } from "../usePlugins";
import {
  confirmLargeVectorDataset,
  confirmVectorCrsTransform,
  type ImportedVectorLayer,
  layerNameFromPath,
} from "./file-import";

interface LayerImportOptions {
  mapControllerRef: RefObject<MapEngine | null>;
  setDropError: Dispatch<SetStateAction<string | null>>;
  setDropMessage: Dispatch<SetStateAction<string | null>>;
  setCrsWarning: Dispatch<SetStateAction<string | null>>;
  viewer?: boolean;
  t: TFunction;
}

/**
 * Adds loaded vector, raster and photo files to the project, shared by the
 * drag-and-drop paths, the KML import handler and the Browser panel's Files tree.
 *
 * @param options - The map engine, the status setters, and `t`.
 * @returns The add helpers the drop handlers and the Browser panel call.
 */
export function useLayerImport({
  mapControllerRef,
  setDropError,
  setDropMessage,
  setCrsWarning,
  viewer = false,
  t,
}: LayerImportOptions) {
  const addImageOverlayLayer = useAppStore((s) => s.addImageOverlayLayer);
  const addTileLayer = useAppStore((s) => s.addTileLayer);
  const addLayerGroup = useAppStore((s) => s.addLayerGroup);
  const moveLayerGroupToGroup = useAppStore((s) => s.moveLayerGroupToGroup);
  const moveLayerToGroup = useAppStore((s) => s.moveLayerToGroup);
  const { isActive: isPluginActive, toggle: togglePlugin } = usePluginRegistry();
  const addLayer = useAppStore((s) => s.addLayer);
  const addGeoJsonLayer = useAppStore((s) => s.addGeoJsonLayer);

  const addImportedVectorLayers = useCallback(
    (importedLayers: ImportedVectorLayer[]) => {
      let lastLayerId: string | null = null;
      // Layers whose coordinates cannot be WGS84; surfaced together after the
      // loop so a multi-file drop reports once rather than per file.
      const nonGeographic: string[] = [];
      // Frame ids for each time-animated overlay sequence (keyed by the loader's
      // group marker), so they can be gathered into one layer group afterward.
      const frameGroups = new Map<string, string[]>();
      // The same for time-tagged KML placemark layers outside any Folder.
      const placemarkFrameGroups = new Map<string, { name: string; ids: string[] }>();
      // KML Folder ancestry becomes nested GeoLibre groups. Prefix keys with
      // the source path so identically named folders from separate files do not
      // get combined when several files are imported in one batch.
      const kmlGroups = new Map<string, string>();
      // GeoJSON layer ids contributed by each source file. A folder-aware KML
      // splits into one layer per placemark, so the final fit needs every id
      // from that file to frame the whole import rather than one placemark.
      const layerIdsBySource = new Map<string, string[]>();
      // Every layer id each source added, of every kind (overlays, models and
      // Super-Overlays too), so a KML/KMZ file's contents can be gathered into
      // one group named after the file (#2722).
      const allLayerIdsBySource = new Map<string, string[]>();
      const recordSourceLayer = (path: string | undefined, layerId: string) => {
        if (!path) return;
        const ids = allLayerIdsBySource.get(path) ?? [];
        ids.push(layerId);
        allLayerIdsBySource.set(path, ids);
      };
      // Tracked across every record kind (not just the GeoJSON ones) so a file
      // whose placemarks are followed by an overlay or model is still
      // recognized as the last source imported.
      let lastSourcePath: string | null = null;
      // Whether any time-tagged KML placemark layer was added, so the Time
      // Slider opens even when every frame already sits in a KML Folder group.
      let hasVectorTimeFrames = false;
      // Pin every incoming out-of-store GeoArrow dataset handle across the whole
      // batch so an early `addGeoJsonLayer` history sweep cannot reclaim datasets
      // belonging to later layers in the same multi-file drop.
      const batchDatasetIds: string[] = [];
      for (const layer of importedLayers) {
        if ("datasetId" in layer && layer.datasetId) {
          pinVectorDataset(layer.datasetId);
          batchDatasetIds.push(layer.datasetId);
        }
      }
      try {
        for (const layer of importedLayers) {
          if (layer.path) lastSourcePath = layer.path;
          if (isLoadedKmlSuperOverlay(layer)) {
            lastLayerId = addTileLayer(layer.name || layerNameFromPath(layer.path), {
              tiles: [layer.url],
              type: "xyz",
              tileSize: layer.tileSize,
              bounds: layer.bounds,
              minzoom: layer.minzoom,
              maxzoom: layer.maxzoom,
              metadata: {
                sourceKind: "kml-super-overlay",
                bounds: layer.bounds,
              },
            });
            recordSourceLayer(layer.path, lastLayerId);
            continue;
          }
          // A KML/KMZ ground overlay becomes an image layer, not a vector one.
          if (isLoadedImageOverlay(layer)) {
            lastLayerId = addImageOverlayLayer(
              // `||` (not `??`) so an empty name falls back to the path, matching
              // the vector branch and the drop toast.
              layer.name || layerNameFromPath(layer.path),
              { url: layer.url, coordinates: layer.coordinates },
              {
                opacity: layer.opacity,
                bounds: layer.bounds,
                sourcePath: layer.path,
                ...(layer.timeSpan ? { timeSpan: layer.timeSpan } : {}),
                ...(layer.visible === false ? { visible: false } : {}),
              },
            );
            recordSourceLayer(layer.path, lastLayerId);
            if (layer.groupId) {
              const ids = frameGroups.get(layer.groupId) ?? [];
              ids.push(lastLayerId);
              frameGroups.set(layer.groupId, ids);
            }
            continue;
          }
          // A KML/KMZ <Model> becomes a deck.gl scenegraph layer.
          if (isLoadedModel(layer)) {
            const modelLayer = buildKmlModelLayer(layer);
            addLayer(modelLayer);
            lastLayerId = modelLayer.id;
            recordSourceLayer(layer.path, lastLayerId);
            continue;
          }
          // `||` (not `??`) so an empty-string name falls back to the path, and
          // matches the name shown in the drop confirmation toast.
          const layerName = layer.name || layerNameFromPath(layer.path);
          // A file that declares WGS84 but holds projected coordinates loads
          // cleanly, lists in the Layers panel, and renders nowhere — the map
          // simply never moves. Warn rather than fail: the data is readable and
          // only the user knows its true CRS.
          const offRange = detectNonGeographicCoordinates(layer.data);
          if (offRange) {
            nonGeographic.push(layerName);
            console.warn(
              `[GeoLibre] "${layerName}" declares geographic coordinates but its values are out of range ` +
                `(max |x| ${Math.round(offRange.maxAbsX).toLocaleString()}, max |y| ${Math.round(
                  offRange.maxAbsY,
                ).toLocaleString()} ` +
                `over ${offRange.sampled.toLocaleString()} sampled coordinates). The file's CRS is almost certainly ` +
                `mislabelled — reproject it, or correct its .prj/crs, and load it again.`,
            );
          }
          const sourceEntry = layer.onlyEntry ? undefined : layer.sourceEntry;
          const hasLoaderPresentation = Boolean(
            layer.style ||
            layer.levelFilter ||
            layer.filterExpression ||
            sourceEntry ||
            layer.visible === false,
          );
          let smartDropPlan: ReturnType<typeof computeSmartAutoCartography> | null = null;
          let smartDropPreviousStyle: ReturnType<typeof initialLayerStyle> | null = null;
          if (
            !hasLoaderPresentation &&
            !viewer &&
            importedLayers.length === 1 &&
            !hasSimpleStyleProperties(layer.data)
          ) {
            const storeState = useAppStore.getState();
            smartDropPreviousStyle = initialLayerStyle({
              geojson: layer.data,
              layers: storeState.layers,
              overrides: { simpleStyleEnabled: false },
            });
            smartDropPlan = computeSmartAutoCartography(
              {
                id: "",
                name: layerName,
                type: "geojson",
                source: { type: "geojson" },
                visible: true,
                opacity: 1,
                style: smartDropPreviousStyle,
                metadata: {},
                geojson: layer.data,
                ...(layer.datasetId ? { datasetId: layer.datasetId } : {}),
              },
              {
                basemapStyleUrl: storeState.basemapStyleUrl,
                existingLayers: storeState.layers,
              },
            );
          }
          lastLayerId = addGeoJsonLayer(layerName, layer.data, layer.path, null, {
            ...(layer.datasetId ? { datasetId: layer.datasetId } : {}),
            ...(layer.crsTransform ? { metadata: { crsTransform: layer.crsTransform } } : {}),
            ...(smartDropPlan ? { style: smartDropPlan.stylePatch } : {}),
            deferGeojson: true,
          });
          recordSourceLayer(layer.path, lastLayerId);
          // Loader-supplied presentation (an IMDF import's stacked floors and
          // floor picker links). `addGeoJsonLayer` picks the default style, so
          // the overrides are merged over it rather than replacing it.
          if (hasLoaderPresentation) {
            const added = useAppStore.getState().layers.find((item) => item.id === lastLayerId);
            if (added) {
              useAppStore.getState().updateLayer(lastLayerId, {
                ...(sourceEntry ? { metadata: { ...added.metadata, sourceEntry } } : {}),
                ...(layer.style ? { style: { ...added.style, ...layer.style } } : {}),
                ...(layer.levelFilter ? { levelFilter: layer.levelFilter } : {}),
                ...(layer.filterExpression ? { filterExpression: layer.filterExpression } : {}),
                ...(layer.visible === false && !layer.timeSpan ? { visible: false } : {}),
              });
            }
          } else if (smartDropPlan && smartDropPreviousStyle) {
            useSmartDropCardStore.getState().showCard(
              {
                ...smartDropPlan,
                summary: { ...smartDropPlan.summary, layerId: lastLayerId },
              },
              smartDropPreviousStyle,
              1,
            );
          }
          // Time-tagged KML placemarks are Time Slider frames, animated through
          // the same `metadata.timeSpan` visibility toggling as ground overlays.
          if (layer.timeSpan) {
            const frameId = lastLayerId;
            const added = useAppStore.getState().layers.find((item) => item.id === frameId);
            useAppStore.getState().updateLayer(frameId, {
              metadata: { ...added?.metadata, timeSpan: layer.timeSpan },
              ...(layer.visible === false ? { visible: false } : {}),
            });
            hasVectorTimeFrames = true;
            // Frames outside any KML Folder are gathered into one group named
            // after their file below; foldered frames already sit in their
            // Folder groups.
            if (layer.groupId && !layer.groupPath?.length) {
              const group = placemarkFrameGroups.get(layer.groupId) ?? {
                name: layerNameFromPath(layer.path),
                ids: [],
              };
              group.ids.push(frameId);
              placemarkFrameGroups.set(layer.groupId, group);
            }
          }
          if (layer.path) {
            const sourceIds = layerIdsBySource.get(layer.path) ?? [];
            sourceIds.push(lastLayerId);
            layerIdsBySource.set(layer.path, sourceIds);
          }
          if (layer.groupPath?.length) {
            let parentId: string | null = null;
            const pathParts: string[] = [];
            for (const folderName of layer.groupPath) {
              pathParts.push(folderName);
              const key = `${layer.path}\0${pathParts.join("\0")}`;
              let groupId = kmlGroups.get(key);
              if (!groupId) {
                groupId = addLayerGroup(folderName);
                if (parentId) moveLayerGroupToGroup(groupId, parentId);
                kmlGroups.set(key, groupId);
              }
              parentId = groupId;
            }
            if (parentId) moveLayerToGroup(lastLayerId, parentId);
          }
        }
      } finally {
        for (const datasetId of batchDatasetIds) unpinVectorDataset(datasetId);
      }

      setCrsWarning(
        nonGeographic.length > 0
          ? t("addData.nonGeographicCoordinates", {
              names: nonGeographic.join(", "),
            })
          : null,
      );

      // Gather each time-animated overlay's frames into one collapsible group so
      // the sequence reads as a single timeline entry, not N stacked layers.
      const sequences = [...frameGroups.values()].filter((ids) => ids.length > 1);
      sequences.forEach((ids, index) => {
        // Suffix when a single drop yields more than one sequence so the groups
        // are distinguishable in the panel (e.g. two independent radar loops).
        const name =
          sequences.length > 1
            ? `${t("kml.timeOverlayGroup")} ${index + 1}`
            : t("kml.timeOverlayGroup");
        addLayerGroup(name, ids);
      });
      for (const { name, ids } of placemarkFrameGroups.values()) {
        if (ids.length > 1) addLayerGroup(name, ids);
      }
      // Runs after every Folder and time-animation group exists, so those
      // groups nest under the file group rather than beside it.
      groupKmlLayersBySourceFile(allLayerIdsBySource);
      const hasTimeAnimation = sequences.length > 0 || hasVectorTimeFrames;
      // Auto-open the Time Slider so a time-animated overlay sequence can be
      // stepped through immediately, without the user hunting for the plugin.
      if (hasTimeAnimation && !isPluginActive(TIME_SLIDER_PLUGIN_ID)) {
        togglePlugin(TIME_SLIDER_PLUGIN_ID, createAppAPI(mapControllerRef));
      }

      if (!shouldZoomToNewLayers()) return;

      // A folder-aware KML becomes one layer per placemark, so framing the last
      // layer alone would open on a single point. Combine the extents of every
      // layer the last source contributed and fit that instead.
      const sourceLayerIds = lastSourcePath ? (layerIdsBySource.get(lastSourcePath) ?? []) : [];
      if (sourceLayerIds.length > 1) {
        const sourceLayerIdSet = new Set(sourceLayerIds);
        const bounds = useAppStore
          .getState()
          .layers.filter((layer) => sourceLayerIdSet.has(layer.id))
          .map(getLayerBounds)
          .filter((value): value is [number, number, number, number] => value !== null);
        if (bounds.length) {
          // Short way round the antimeridian, not a plain min/max (GeoLibre#3469).
          const combined = unionLonLatExtents(bounds);
          if (combined) mapControllerRef.current?.fitBounds(combined);
          return;
        }
      }

      const importedLayer = useAppStore.getState().layers.find((layer) => layer.id === lastLayerId);
      if (importedLayer) {
        // A deck.gl-backed layer (e.g. a KML <Model> scenegraph) mounts its
        // overlay on the next render; fitting synchronously here races that
        // mount and the camera move is lost. Defer the fit past the mount so
        // it frames the model. MapLibre-native layers fit synchronously.
        if (importedLayer.type === "deckgl-viz") {
          const layerId = importedLayer.id;
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              window.setTimeout(() => {
                const current = useAppStore.getState().layers.find((layer) => layer.id === layerId);
                if (current) mapControllerRef.current?.fitLayer(current);
              }, 50);
            });
          });
        } else {
          mapControllerRef.current?.fitLayer(importedLayer);
        }
      }
    },
    [
      addGeoJsonLayer,
      addImageOverlayLayer,
      addTileLayer,
      addLayer,
      addLayerGroup,
      moveLayerGroupToGroup,
      moveLayerToGroup,
      isPluginActive,
      togglePlugin,
      t,
      mapControllerRef,
      setCrsWarning,
      viewer,
    ],
  );

  useEffect(() => {
    setKmlFileImportHandler(async (imports) => {
      const startProjectGen = useAppStore.getState().projectGeneration;
      setDropError(null);
      // Matches the drop handlers: the catch below sets `dropError` without
      // reaching `addImportedVectorLayers`, so without this a previous file's
      // banner would sit beside the new error.
      setCrsWarning(null);
      try {
        const paths = imports
          .map(({ sourcePath }) => sourcePath)
          .filter((sourcePath): sourcePath is string => typeof sourcePath === "string");
        // Prefer the filesystem paths the desktop picker reports: a Super-Overlay
        // records its source in the tile URL so a saved project can re-read the
        // pyramid, which a path-less browser File cannot support.
        const guardedCrsTransform = async (sourceCrs: string, context: { name: string }) => {
          if (useAppStore.getState().projectGeneration !== startProjectGen) {
            return { proceed: false, record: null };
          }
          return confirmVectorCrsTransform(sourceCrs, context);
        };
        const layers =
          paths.length === imports.length
            ? await loadDroppedVectorPaths(paths, {
                onLargeDataset: confirmLargeVectorDataset,
                onCrsTransform: guardedCrsTransform,
              })
            : await loadDroppedVectorFiles(
                imports.map(({ file }) => file),
                {
                  onLargeDataset: confirmLargeVectorDataset,
                  onCrsTransform: guardedCrsTransform,
                },
              );
        if (useAppStore.getState().projectGeneration !== startProjectGen) {
          unregisterLoadedKmlSuperOverlays(layers, useAppStore.getState().layers);
          for (const layer of layers) {
            if (isLoadedVectorLayer(layer) && layer.datasetId) {
              deleteVectorDataset(layer.datasetId);
            }
          }
          return;
        }
        addImportedVectorLayers(layers);
      } catch (error) {
        if (useAppStore.getState().projectGeneration !== startProjectGen) return;
        setDropError(error instanceof Error ? error.message : t("kml.importFailed"));
      }
    });
    return () => setKmlFileImportHandler(null);
  }, [addImportedVectorLayers, t, setDropError, setCrsWarning]);

  const addDroppedPhotos = useCallback(
    (result: GeotaggedPhotoResult | null): number => {
      if (!result || result.located === 0) return 0;
      const layerId = addGeoJsonLayer(t("addData.photos.defaultName"), result.featureCollection);
      const layer = useAppStore.getState().layers.find((existing) => existing.id === layerId);
      if (layer && shouldZoomToNewLayers()) mapControllerRef.current?.fitLayer(layer);
      // Report skipped (no-GPS) photos too, mirroring the Add Data dialog's
      // summary, so a partially-skipped drop isn't silent.
      const summary = t("addData.photos.addedSummary", {
        count: result.located,
      });
      const skippedNote =
        result.skipped > 0 ? ` ${t("addData.photos.skippedNote", { count: result.skipped })}` : "";
      setDropMessage(summary + skippedNote);
      return result.located;
    },
    [addGeoJsonLayer, t, mapControllerRef, setDropMessage],
  );

  const addDroppedRasters = useCallback(
    async (
      rasters: DroppedRaster[],
      options?: { signal?: AbortSignal },
    ): Promise<{ added: number; cancelled: number }> => {
      if (!rasters.length) return { added: 0, cancelled: 0 };
      const startProjectGen = useAppStore.getState().projectGeneration;
      // Bind every raster drop (even callers that do not pass an AbortSignal) to
      // the active projectGeneration so switching projects while awaiting a CRS
      // prompt immediately retires the prompt and never places into the new project.
      const runAbort = new AbortController();
      const onCallerAbort = () => runAbort.abort();
      if (options?.signal) {
        if (options.signal.aborted) runAbort.abort();
        else options.signal.addEventListener("abort", onCallerAbort, { once: true });
      }
      const unsubscribeProject = useAppStore.subscribe((state) => {
        if (state.projectGeneration !== startProjectGen && !runAbort.signal.aborted) {
          runAbort.abort(new DOMException("Project changed", "AbortError"));
        }
      });

      const appAPI = createAppAPI(mapControllerRef);
      let addedCount = 0;
      let cancelledCount = 0;
      try {
        for (const raster of rasters) {
          if (
            runAbort.signal.aborted ||
            useAppStore.getState().projectGeneration !== startProjectGen
          ) {
            cancelledCount += 1;
            break;
          }
          const rasterId = `raster-${crypto.randomUUID().slice(0, 8)}`;
          try {
            const crsCheck = await confirmRasterCrsBeforePlace(raster.source, raster.name, {
              signal: runAbort.signal,
            });
            if (
              runAbort.signal.aborted ||
              useAppStore.getState().projectGeneration !== startProjectGen
            ) {
              cancelledCount += 1;
              break;
            }
            if (!crsCheck.proceed) {
              cancelledCount += 1;
              continue;
            }
            // Retain the approved CRS record against our operation-owned layer ID
            // so a striped GeoTIFF handed off to COG conversion preserves it.
            rememberPendingRasterCrsTransform(rasterId, crsCheck.record);
            // `path` is present only for a desktop pick/drop; it is what lets a saved
            // project reload the raster instead of dropping it (issue #1463).
            const layerId = await addRasterToMap(appAPI, raster.source, {
              id: rasterId,
              name: raster.name,
              ...(raster.path ? { localPath: raster.path } : {}),
              signal: runAbort.signal,
            });
            attachCrsTransformMetadata(layerId, crsCheck.record);
            addedCount += 1;
          } catch (error) {
            if (
              runAbort.signal.aborted ||
              useAppStore.getState().projectGeneration !== startProjectGen
            ) {
              consumePendingRasterCrsTransform(rasterId);
              cancelledCount += 1;
              break;
            }
            // A striped GeoTIFF is handed to the convert-to-COG offer, which owns
            // its layer (and its pending CRS record) from here. It is not a failed
            // drop, and must not abort the files dropped with it.
            if (!isRecoverableNonTiledRasterError(error)) {
              consumePendingRasterCrsTransform(rasterId);
              throw error;
            }
            addedCount += 1;
          }
        }
      } finally {
        unsubscribeProject();
        options?.signal?.removeEventListener("abort", onCallerAbort);
      }
      return { added: addedCount, cancelled: cancelledCount };
    },
    [mapControllerRef],
  );

  // Add a single local file (from the Browser panel's Files tree or Quick Data)
  // as a layer, reusing the same loaders + store dispatch as drag-and-drop.
  // Resolves to an inline error message, or null on success. Vector/raster only;
  // MBTiles go through the Add Data dialog. Bound to the originating
  // projectGeneration so switching projects while a file loads discards stale
  // vector/raster results and cleans up temporary resources.
  const addFilePath = useCallback(
    async (path: string, options?: { layerName?: string }): Promise<string | null> => {
      const customName = options?.layerName?.trim() || undefined;
      const requestProjectGen = useAppStore.getState().projectGeneration;
      const isProjectStale = () => useAppStore.getState().projectGeneration !== requestProjectGen;
      try {
        if (isRasterFileName(path)) {
          const abortController = new AbortController();
          const unsubscribe = useAppStore.subscribe((state) => {
            if (state.projectGeneration !== requestProjectGen && !abortController.signal.aborted) {
              abortController.abort(new DOMException("Project changed", "AbortError"));
            }
          });
          try {
            const rasters = await loadDroppedRasterPaths([path]);
            if (isProjectStale() || abortController.signal.aborted) return null;
            const namedRasters = customName
              ? rasters.map((raster) => ({ ...raster, name: customName }))
              : rasters;
            const rasterResult = await addDroppedRasters(namedRasters, {
              signal: abortController.signal,
            });
            if (isProjectStale() || abortController.signal.aborted) return null;
            if (rasterResult.added > 0) return null;
            return rasterResult.cancelled > 0 ? null : t("browser.addFileFailed");
          } catch (error) {
            if (abortController.signal.aborted || isProjectStale()) return null;
            throw error;
          } finally {
            unsubscribe();
          }
        }
        let cancelled = false;
        const importedLayers = await loadDroppedVectorPaths([path], {
          // Same large-dataset confirmation the drag-and-drop / Open Vector File
          // paths use, so clicking a big file in the tree can't silently hang.
          onLargeDataset: (dataset) => {
            if (isProjectStale()) {
              cancelled = true;
              return false;
            }
            const accepted = confirmLargeVectorDataset(dataset);
            cancelled = !accepted;
            return accepted;
          },
          onCrsTransform: async (sourceCrs, context) => {
            if (isProjectStale()) {
              cancelled = true;
              return { proceed: false, record: null };
            }
            const result = await confirmVectorCrsTransform(sourceCrs, context);
            if (!result.proceed) cancelled = true;
            return result;
          },
        });
        if (isProjectStale()) {
          unregisterLoadedKmlSuperOverlays(importedLayers, useAppStore.getState().layers);
          for (const layer of importedLayers) {
            if ("datasetId" in layer && layer.datasetId) {
              deleteVectorDataset(layer.datasetId);
            }
          }
          return null;
        }
        // A declined large-file prompt is a cancellation, not a failure;
        // loadDroppedVectorPaths can still return valid layers (e.g. KML ground
        // overlays / models) alongside a declined placemark-vector load, so only
        // treat an empty result as a cancel/no-op; otherwise add what loaded.
        if (!importedLayers.length) {
          return cancelled ? null : t("browser.addFileFailed");
        }
        const namedLayers =
          customName && importedLayers.length === 1 && isLoadedVectorLayer(importedLayers[0])
            ? [{ ...importedLayers[0], name: customName }]
            : importedLayers;
        addImportedVectorLayers(namedLayers);
        return null;
      } catch (error) {
        if (isProjectStale()) return null;
        const message =
          error instanceof Error
            ? error.message.trim()
            : typeof error === "string"
              ? error.trim()
              : "";
        return message || t("browser.addFileFailed");
      }
    },
    [addDroppedRasters, addImportedVectorLayers, t],
  );

  const finishDrop = useCallback(
    (importedLayers: ImportedVectorLayer[], rasterCount: number, containerCount = 0) => {
      if (!importedLayers.length && !rasterCount && !containerCount) {
        throw new Error("Drop a supported vector or raster file.");
      }
      if (importedLayers.length) addImportedVectorLayers(importedLayers);
      // Name the layer when a single vector file was dropped (the common case)
      // so the confirmation echoes what the user just added, instead of a bare
      // count that can read like "nothing happened" while the source panel
      // stays open (opengeos/GeoLibre#666).
      if (importedLayers.length === 1 && !rasterCount && !containerCount) {
        const only = importedLayers[0];
        // `||` (not `??`) so an empty-string name also falls back to the path.
        setDropMessage(
          t("toolbar.fileDrop.addedLayer", {
            name: only.name || layerNameFromPath(only.path),
          }),
        );
        return;
      }
      // Full-sentence keys (rather than a JS-assembled summary) keep word
      // order and the connector inside the translation catalog. The mixed
      // case composes two independently pluralized noun phrases into its
      // sentence, since one i18next key can pluralize only a single count.
      const vectorCount = importedLayers.length + containerCount;
      setDropMessage(
        vectorCount && rasterCount
          ? t("toolbar.fileDrop.addedBoth", {
              vector: t("toolbar.fileDrop.bothVectorLayers", {
                count: vectorCount,
              }),
              raster: t("toolbar.fileDrop.bothRasterLayers", {
                count: rasterCount,
              }),
            })
          : vectorCount
            ? t("toolbar.fileDrop.addedVectorLayers", {
                count: vectorCount,
              })
            : t("toolbar.fileDrop.addedRasterLayers", { count: rasterCount }),
      );
    },
    [addImportedVectorLayers, t, setDropMessage],
  );

  return { addDroppedPhotos, addDroppedRasters, addFilePath, finishDrop };
}

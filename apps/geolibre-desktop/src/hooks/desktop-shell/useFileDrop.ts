import {
  deleteVectorDataset,
  isWgs84Canonical,
  shouldZoomToNewLayers,
  useAppStore,
  type CrsTransformMetadataRecord,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import type { GeoLibreAppAPI } from "@geolibre/plugins";
import {
  addVectorFileLayersToMap,
  removeVectorFileLayersFromMap,
} from "@geolibre/plugins/maplibre-vector";
import { listFileHandlers } from "@geolibre/plugins/runtime";
import { prepareRasterControl } from "@geolibre/plugins/maplibre-raster";
import type { TFunction } from "i18next";
import {
  type Dispatch,
  type DragEvent,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { isCityModelArchive, isZipName } from "../../lib/city-model-zip";
import { CITYJSON_MAX_BYTES, isCityModelFile, isCityModelPath } from "../../lib/cityjson";
import { localFileSizeBytes, readLocalFileRange } from "../../lib/file-io/local-fs";
import { unregisterLoadedKmlSuperOverlays } from "../../lib/file-io/loaded-layer";
import { importGeoPackageDrops } from "../../lib/geopackage-drop";
import type { GeoPackageTableCrs } from "../../lib/gpkg-reader";
import { attachCrsTransformMetadata } from "../../lib/raster-crs-guard";
import { readableDropPaths } from "../../lib/sandbox-drop";
import {
  captureDroppedDirectories,
  offerBrowserDrop,
  offerDesktopDrop,
  reportFileHandlerDrop,
} from "../../lib/plugin-file-drop";
import {
  type DroppedPointCloud,
  dropErrorMessage,
  importPointCloudDrops,
  isPointCloudFileName,
  readDroppedPointClouds,
} from "../../lib/lidar-drop";
import type { GeotaggedPhotoResult } from "../../lib/geotagged-photos";
import { isPhotoDropFileName } from "../../lib/photo-file-names";
import {
  addOsmPbfLayers,
  isOsmPbfFileName,
  loadOsmPbf,
  osmPbfBaseName,
  OsmPbfTooLargeError,
  OSM_PBF_SIZE_WARN_BYTES,
} from "../../lib/osm-pbf-loader";
import {
  isGeoLibreProjectFileName,
  isLoadedVectorLayer,
  isTauri,
  loadDroppedPhotoFiles,
  loadDroppedPhotoPaths,
  loadDroppedRasterFiles,
  loadDroppedRasterPaths,
  loadDroppedVectorFiles,
  loadDroppedVectorPaths,
  readLocalFileBytes,
  readLocalFileText,
  type DroppedRaster,
} from "../../lib/tauri-io";
import {
  confirmCrsTransformPlacement,
  promptGeoPackageTableSelection,
} from "../useCrsTransformWarning";
import type { LayoutOptions } from "../useLayoutOptions";
import { createAppAPI } from "../usePlugins";
import type { useProjectFileActions } from "../useProjectFileActions";
import {
  confirmLargeVectorDataset,
  confirmVectorCrsTransform,
  type ImportedVectorLayer,
} from "./file-import";

function hasDroppedFiles(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer.types).includes("Files");
}

function cleanupStaleImportedLayers(layers: ImportedVectorLayer[]): void {
  unregisterLoadedKmlSuperOverlays(layers, useAppStore.getState().layers);
  for (const layer of layers) {
    if (isLoadedVectorLayer(layer) && layer.datasetId) {
      deleteVectorDataset(layer.datasetId);
    }
  }
}

async function addGeoPackageWithCrsGuard(
  appAPI: GeoLibreAppAPI,
  file: File,
  sourcePath: string | undefined,
  startProjectGen: number,
): Promise<{ added: number; cancelled: boolean }> {
  if (useAppStore.getState().projectGeneration !== startProjectGen) {
    return { added: 0, cancelled: true };
  }
  // Only pre-inspection is best-effort; CRS evaluation/prompt errors propagate
  // rather than silently bypassing confirmation.
  let tableEntries: GeoPackageTableCrs[] = [];
  try {
    const { readGeoPackageTableCrsList } = await import("../../lib/gpkg-reader");
    const bytes = new Uint8Array(await file.arrayBuffer());
    tableEntries = await readGeoPackageTableCrsList(bytes);
  } catch {
    // Best-effort pre-inspection; let addVectorFileLayersToMap surface read errors.
  }

  if (useAppStore.getState().projectGeneration !== startProjectGen) {
    return { added: 0, cancelled: true };
  }

  // For multi-table GeoPackages that include at least one non-WGS84 table, let
  // the user pick which tables to import BEFORE running CRS confirmation so an
  // unwanted or unavailable table never blocks importing a WGS84 table.
  let selectedTables: string[] | undefined;
  let entriesToCheck = tableEntries;
  if (
    tableEntries.length > 1 &&
    tableEntries.some((entry) => entry.crs !== null && !isWgs84Canonical(entry.crs))
  ) {
    const chosen = await promptGeoPackageTableSelection(
      file.name,
      tableEntries.map((entry) => ({ tableName: entry.table, crsLabel: entry.crs })),
    );
    if (
      !chosen ||
      chosen.length === 0 ||
      useAppStore.getState().projectGeneration !== startProjectGen
    ) {
      return { added: 0, cancelled: true };
    }
    selectedTables = chosen;
    const chosenSet = new Set(chosen);
    entriesToCheck = tableEntries.filter((entry) => chosenSet.has(entry.table));
  }

  // Prompt once per distinct non-WGS84 CRS among selected tables and keep each
  // table mapped to its own record.
  const recordByCrs = new Map<string, CrsTransformMetadataRecord | null>();
  for (const entry of entriesToCheck) {
    if (!entry.crs || recordByCrs.has(entry.crs)) continue;
    if (useAppStore.getState().projectGeneration !== startProjectGen) {
      return { added: 0, cancelled: true };
    }
    const crsCheck = await confirmCrsTransformPlacement(entry.crs, {
      layerName: entriesToCheck.length > 1 ? `${file.name} (${entry.table})` : file.name,
      // maplibre-gl-vector reads GeoPackages via DuckDB-WASM Spatial (GDAL/PROJ),
      // which can transform some codes/WKTs not bundled in the browser proj4 evaluator.
      allowContinueOnUnavailable: true,
    });
    if (!crsCheck.proceed) {
      return { added: 0, cancelled: true };
    }
    recordByCrs.set(entry.crs, crsCheck.record);
  }

  if (useAppStore.getState().projectGeneration !== startProjectGen) {
    return { added: 0, cancelled: true };
  }

  const recordByTable = new Map<string, CrsTransformMetadataRecord | null>();
  for (const entry of entriesToCheck) {
    recordByTable.set(
      entry.table.toLowerCase(),
      entry.crs ? (recordByCrs.get(entry.crs) ?? null) : null,
    );
  }

  const addedLayers = await addVectorFileLayersToMap(appAPI, file, {
    sourcePath,
    ...(selectedTables ? { sourceLayers: selectedTables } : {}),
  });
  if (useAppStore.getState().projectGeneration !== startProjectGen) {
    await removeVectorFileLayersFromMap(
      appAPI,
      addedLayers.map((added) => added.id),
    );
    return { added: 0, cancelled: true };
  }
  if (addedLayers.length > 0 && recordByCrs.size > 0) {
    const singleTableRecord =
      entriesToCheck.length === 1 && addedLayers.length === 1 && entriesToCheck[0].crs
        ? (recordByCrs.get(entriesToCheck[0].crs) ?? null)
        : null;
    for (const added of addedLayers) {
      const storeLayer = useAppStore.getState().layers.find((layer) => layer.id === added.id);
      const sourceEntry =
        typeof storeLayer?.metadata.sourceEntry === "string"
          ? storeLayer.metadata.sourceEntry.toLowerCase()
          : undefined;
      const matchedRecord =
        (sourceEntry ? recordByTable.get(sourceEntry) : undefined) ??
        recordByTable.get(added.name.toLowerCase()) ??
        singleTableRecord;
      if (matchedRecord) {
        attachCrsTransformMetadata(added.id, matchedRecord);
      }
    }
  }
  return { added: addedLayers.length, cancelled: false };
}

interface FileDropOptions {
  layoutOptions: LayoutOptions;
  mapControllerRef: RefObject<MapEngine | null>;
  projectFilesRef: RefObject<ReturnType<typeof useProjectFileActions>>;
  setDropError: Dispatch<SetStateAction<string | null>>;
  setDropMessage: Dispatch<SetStateAction<string | null>>;
  setCrsWarning: Dispatch<SetStateAction<string | null>>;
  clearDropMessageLater: () => void;
  finishDrop: (
    importedLayers: ImportedVectorLayer[],
    rasterCount: number,
    containerCount?: number,
  ) => void;
  addDroppedRasters: (rasters: DroppedRaster[]) => Promise<{ added: number; cancelled: number }>;
  addDroppedPhotos: (result: GeotaggedPhotoResult | null) => number;
  t: TFunction;
}

/**
 * Drag-and-drop file import onto the shell: the webview drag handlers, the
 * Tauri native drop listener, and the drop overlay state.
 *
 * @param options - The layout (viewer/capability gate), the map engine, the
 *   project-file actions, the status setters, the add helpers, and `t`.
 * @returns Whether files are being dragged over the shell, and the drag handlers.
 */
export function useFileDrop({
  layoutOptions,
  mapControllerRef,
  projectFilesRef,
  setDropError,
  setDropMessage,
  setCrsWarning,
  clearDropMessageLater,
  finishDrop,
  addDroppedRasters,
  addDroppedPhotos,
  t,
}: FileDropOptions) {
  const dragDepthRef = useRef(0);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const addGeoJsonLayer = useAppStore((s) => s.addGeoJsonLayer);

  // Dropping a file adds a layer to the project, so it belongs with the menus,
  // shortcuts, and command palette the viewer preset switches off — otherwise
  // drag and drop is a way back into authoring that the read-only chrome never
  // advertises. A deployment that withheld `data:add` closes the same door for
  // the same reason: hiding the Add Data menu means nothing if a file dragged
  // onto the map still loads (issue #1673). Both drop paths are gated: the
  // Tauri native listener here and the webview handlers below.
  const deploymentCapabilities = useAppStore((s) => s.deploymentCapabilities);
  const dropDisabled = layoutOptions.viewer || !deploymentCapabilities.has("data:add");

  // LAS/LAZ/COPC files load into the LiDAR control, not the vector/raster pipeline.
  const addPointClouds = useCallback(
    (clouds: DroppedPointCloud[]) =>
      importPointCloudDrops(clouds, {
        app: createAppAPI(mapControllerRef),
        setMessage: setDropMessage,
        setError: setDropError,
        t,
      }),
    [mapControllerRef, setDropError, setDropMessage, t],
  );

  useEffect(() => {
    if (!isTauri() || dropDisabled) return;

    let unlisten: (() => void) | null = null;
    let disposed = false;

    void import("@tauri-apps/api/webview").then(({ getCurrentWebview }) => {
      if (disposed) return;
      void getCurrentWebview()
        .onDragDropEvent(async (event) => {
          if (event.payload.type === "enter" || event.payload.type === "over") {
            setIsDraggingFiles(true);
            // Match the perceived speed of Add Raster Layer: that flow warms
            // the lazy raster control while its native picker is open. A map
            // drop otherwise starts all initialization only after release.
            // Fire-and-forget here so drag feedback never waits on imports.
            if (event.payload.type === "enter") {
              void prepareRasterControl(createAppAPI(mapControllerRef)).catch((error) => {
                console.warn("[GeoLibre] Could not prepare the raster drop handler", error);
              });
            }
            return;
          }

          if (event.payload.type === "leave") {
            setIsDraggingFiles(false);
            return;
          }

          setIsDraggingFiles(false);
          setDropError(null);
          // Matches the browser drop handler: a warning about a previous file
          // must not linger over an unrelated drop.
          setCrsWarning(null);
          setDropMessage(t("toolbar.fileDrop.importing"));
          // Read before anything is awaited, so a project opened meanwhile is noticed.
          const droppedOn = useAppStore.getState().projectLoadCount;
          const dropProjectGen = useAppStore.getState().projectGeneration;

          try {
            const paths = await readableDropPaths(event.payload.paths, setDropError, t);
            if (paths.length === 0) return setDropMessage(null);
            const projectPaths = paths.filter(isGeoLibreProjectFileName);
            if (projectPaths.length > 0) {
              if (!deploymentCapabilities.has("project:edit")) {
                throw new Error(t("toolbar.error.projectDropNotAllowed"));
              }
              if (paths.length !== 1) {
                throw new Error(t("toolbar.error.multipleProjectDrop"));
              }
              const projectPath = projectPaths[0];
              if (!projectPath) return;
              await projectFilesRef.current.handleDroppedProject(
                await readLocalFileText(projectPath),
                projectPath,
              );
              setDropMessage(null);
              return;
            }
            // OSM PBF files split into three layers, so they bypass the normal
            // single-FeatureCollection pipeline (which would otherwise route a
            // .pbf to DuckDB ST_Read and merge it).
            const offer = await offerDesktopDrop(paths, listFileHandlers());
            const handledByPlugin = reportFileHandlerDrop(offer, setDropMessage, setDropError, t);
            const pbfPaths = offer.unclaimed.filter((path) => isOsmPbfFileName(path));
            const cloudPaths = offer.unclaimed.filter((path) => isPointCloudFileName(path));
            // City models are JSON or GML by extension, so they are taken out
            // before the vector loader would read them as plain features.
            const cityPaths: string[] = [];
            for (const path of offer.unclaimed) {
              const isCity =
                (await isCityModelPath(
                  path,
                  {
                    size: () => localFileSizeBytes(path),
                    range: (offset, length) => readLocalFileRange(path, offset, length),
                    bytes: () => readLocalFileBytes(path),
                  },
                  CITYJSON_MAX_BYTES,
                )) ||
                (await isCityModelArchive(
                  path,
                  () => localFileSizeBytes(path),
                  (offset, length) => readLocalFileRange(path, offset, length),
                  CITYJSON_MAX_BYTES,
                ));
              if (isCity) cityPaths.push(path);
            }
            const otherPaths = offer.unclaimed.filter(
              (path) =>
                !isOsmPbfFileName(path) && !isPointCloudFileName(path) && !cityPaths.includes(path),
            );
            const onReadError = (name: string, error: unknown) =>
              setDropError(dropErrorMessage(name, error));
            await addPointClouds(
              await readDroppedPointClouds(cloudPaths, readLocalFileBytes, onReadError),
            );
            const handledElsewhere =
              handledByPlugin || pbfPaths.length + cloudPaths.length + cityPaths.length > 0;
            if (cityPaths.length > 0) {
              // Loaded when needed: it brings the coordinate system tables.
              const { importCityJsonDrops } =
                await import("../../components/layout/add-data/cityjson-add");
              const count = await importCityJsonDrops(
                cityPaths.map((path) => ({
                  path,
                  size: () => localFileSizeBytes(path),
                  read: (): Promise<string | Uint8Array> =>
                    isZipName(path) ? readLocalFileBytes(path) : readLocalFileText(path),
                })),
                { map: mapControllerRef.current, onError: setDropError, t, project: droppedOn },
              );
              setDropMessage(
                count > 0 ? t("toolbar.fileDrop.addedCityJsonLayers", { count }) : null,
              );
            }

            if (pbfPaths.length > 0) {
              const { readFile, stat } = await import("@tauri-apps/plugin-fs");
              for (const path of pbfPaths) {
                const name = path.split(/[/\\]/).pop() || "osm";
                try {
                  // Check the size via metadata before reading the file into
                  // memory, so the guard runs before a huge extract is loaded.
                  const { size } = await stat(path);
                  if (size >= OSM_PBF_SIZE_WARN_BYTES) {
                    const sizeMb = Math.round(size / (1024 * 1024));
                    // window.confirm is blocking and adequate here; note that a
                    // few webview builds may suppress JS dialogs, in which case
                    // it returns false and the file is skipped.
                    if (
                      !window.confirm(t("toolbar.fileDrop.largeOsmPbfConfirm", { name, sizeMb }))
                    ) {
                      continue;
                    }
                  }
                  setDropMessage(t("toolbar.fileDrop.parsing", { name }));
                  const bytes = await readFile(path);
                  // Guard against a subview Uint8Array: .buffer would include
                  // extra bytes and corrupt the parse, so slice to the exact view.
                  const buffer =
                    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
                      ? (bytes.buffer as ArrayBuffer)
                      : (bytes.buffer.slice(
                          bytes.byteOffset,
                          bytes.byteOffset + bytes.byteLength,
                        ) as ArrayBuffer);
                  const layers = await loadOsmPbf(buffer);
                  const added = addOsmPbfLayers(
                    addGeoJsonLayer,
                    osmPbfBaseName(name),
                    path,
                    layers,
                  );
                  if (added > 0 && layers.bounds && shouldZoomToNewLayers()) {
                    mapControllerRef.current?.fitBounds(layers.bounds);
                  }
                  setDropMessage(
                    added > 0
                      ? t("toolbar.fileDrop.addedOsmPbfLayers", { count: added, name })
                      : t("toolbar.fileDrop.osmPbfNoFeatures", { name }),
                  );
                } catch (err) {
                  // Isolate per-file failures so one bad PBF doesn't abandon the
                  // rest of the drop.
                  setDropMessage(null);
                  setDropError(
                    err instanceof OsmPbfTooLargeError
                      ? t("toolbar.error.osmPbfTooLarge")
                      : t("toolbar.fileDrop.couldNotParse", {
                          name,
                          message: err instanceof Error ? err.message : String(err),
                        }),
                  );
                }
              }
            }

            // Geotagged photos become their own point layer; TIFF stays on the
            // raster path. Handle them before the vector/raster pipeline so a
            // dropped .jpg isn't routed to the DuckDB vector loader.
            const photoResult = await loadDroppedPhotoPaths(otherPaths);
            const photoCount = addDroppedPhotos(photoResult);
            // Surface a clear message when every dropped photo lacked GPS, so
            // the drop doesn't complete silently.
            if (photoResult && photoCount === 0 && photoResult.total > 0) {
              setDropError(t("addData.photos.errorNoGps", { count: photoResult.total }));
            }
            const restPaths = otherPaths.filter((path) => !isPhotoDropFileName(path));

            if (restPaths.length > 0) {
              const droppedRasters = await loadDroppedRasterPaths(restPaths);
              if (useAppStore.getState().projectGeneration !== dropProjectGen) return;
              const rasterResult = await addDroppedRasters(droppedRasters);
              if (useAppStore.getState().projectGeneration !== dropProjectGen) return;
              let gpkgCancelled = false;
              const containers = await importGeoPackageDrops(restPaths, {
                readPath: readLocalFileBytes,
                addFile: async (file, sourcePath) => {
                  const result = await addGeoPackageWithCrsGuard(
                    createAppAPI(mapControllerRef),
                    file,
                    sourcePath,
                    dropProjectGen,
                  );
                  if (result.cancelled) gpkgCancelled = true;
                  return result.added;
                },
                onError: (name, error) => {
                  if (useAppStore.getState().projectGeneration !== dropProjectGen) return;
                  setDropError(
                    `${name}: ${error instanceof Error ? error.message : String(error)}`,
                  );
                },
              });
              if (useAppStore.getState().projectGeneration !== dropProjectGen) return;
              let vectorCancelled = false;
              const importedLayers = await loadDroppedVectorPaths(containers.remaining, {
                onLargeDataset: (dataset) => {
                  if (useAppStore.getState().projectGeneration !== dropProjectGen) {
                    vectorCancelled = true;
                    return false;
                  }
                  const accepted = confirmLargeVectorDataset(dataset);
                  if (!accepted) vectorCancelled = true;
                  return accepted;
                },
                onCrsTransform: async (sourceCrs, context) => {
                  if (useAppStore.getState().projectGeneration !== dropProjectGen) {
                    vectorCancelled = true;
                    return { proceed: false, record: null };
                  }
                  const result = await confirmVectorCrsTransform(sourceCrs, context);
                  if (!result.proceed) vectorCancelled = true;
                  return result;
                },
              });
              if (useAppStore.getState().projectGeneration !== dropProjectGen) {
                cleanupStaleImportedLayers(importedLayers);
                return;
              }
              const anyCancelled = rasterResult.cancelled > 0 || vectorCancelled || gpkgCancelled;
              // See the browser handler: skip finishDrop's empty-input error
              // when PBF, photo, or user-cancelled items were present.
              if (
                importedLayers.length > 0 ||
                rasterResult.added > 0 ||
                containers.layerCount > 0 ||
                (!anyCancelled &&
                  !handledElsewhere &&
                  photoResult === null &&
                  containers.count === 0)
              ) {
                finishDrop(importedLayers, rasterResult.added, containers.layerCount);
              } else if (!handledElsewhere && photoResult === null) {
                setDropMessage(null);
              }
            }
          } catch (error) {
            if (useAppStore.getState().projectGeneration !== dropProjectGen) return;
            setDropMessage(null);
            setDropError(
              error instanceof Error ? error.message : t("toolbar.fileDrop.couldNotImport"),
            );
          } finally {
            clearDropMessageLater();
          }
        })
        .then((nextUnlisten) => {
          if (disposed) {
            nextUnlisten();
          } else {
            unlisten = nextUnlisten;
          }
        })
        .catch((error) => {
          console.warn("Could not attach Tauri drag and drop handler", error);
        });
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [
    addPointClouds,
    clearDropMessageLater,
    finishDrop,
    addDroppedRasters,
    addDroppedPhotos,
    addGeoJsonLayer,
    deploymentCapabilities,
    dropDisabled,
    t,
    mapControllerRef,
    projectFilesRef,
    setCrsWarning,
    setDropError,
    setDropMessage,
  ]);

  const handleDragEnter = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (dropDisabled || !hasDroppedFiles(event)) return;
      event.preventDefault();
      dragDepthRef.current += 1;
      setIsDraggingFiles(true);
    },
    [dropDisabled],
  );

  const handleDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      // Leaving the default action in place makes the browser refuse the drop,
      // so the overlay never appears and nothing is imported. A drop we will
      // *not* import still has to be cancelled here, though: the browser's own
      // default is to navigate the tab to the dropped file, which would take a
      // viewer or a locked-down kiosk out of the app entirely. Cancel either
      // way, and say so with the cursor.
      if (!hasDroppedFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = dropDisabled ? "none" : "copy";
    },
    [dropDisabled],
  );

  const handleDragLeave = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (dropDisabled || !hasDroppedFiles(event)) return;
      event.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setIsDraggingFiles(false);
    },
    [dropDisabled],
  );

  const handleDrop = useCallback(
    async (event: DragEvent<HTMLDivElement>) => {
      if (!hasDroppedFiles(event)) return;
      // Cancel before the capability check, for the same reason as dragover:
      // an uncancelled drop navigates away from the app.
      event.preventDefault();
      if (dropDisabled) return;
      const folders = captureDroppedDirectories(event.dataTransfer);
      dragDepthRef.current = 0;
      setIsDraggingFiles(false);
      setDropError(null);
      // Not auto-dismissed on the status timeout (it has its own Close button),
      // so it is cleared here instead: a warning about a previous file must not
      // linger over an unrelated drop.
      setCrsWarning(null);
      setDropMessage(t("toolbar.fileDrop.importing"));
      // Read before anything is awaited, so a project opened meanwhile is noticed.
      const droppedOn = useAppStore.getState().projectLoadCount;
      const dropProjectGen = useAppStore.getState().projectGeneration;

      try {
        const allFiles = Array.from(event.dataTransfer.files);
        const projectFilesInDrop = allFiles.filter((file) => isGeoLibreProjectFileName(file.name));
        if (projectFilesInDrop.length > 0) {
          if (!deploymentCapabilities.has("project:edit")) {
            throw new Error(t("toolbar.error.projectDropNotAllowed"));
          }
          if (allFiles.length !== 1) {
            throw new Error(t("toolbar.error.multipleProjectDrop"));
          }
          const projectFile = projectFilesInDrop[0];
          if (!projectFile) return;
          await projectFilesRef.current.handleDroppedProject(await projectFile.text(), null);
          setDropMessage(null);
          return;
        }
        // OSM PBF files produce three separate layers (points/lines/polygons),
        // so they bypass the single-FeatureCollection vector drop pipeline.
        // Handle them first, then run the rest through the normal pipeline —
        // finishDrop throws on an empty list, so only call it when non-PBF
        // files were dropped.
        const offer = await offerBrowserDrop(allFiles, folders, listFileHandlers());
        const handledByPlugin = reportFileHandlerDrop(offer, setDropMessage, setDropError, t);
        const pbfFiles = offer.unclaimed.filter((file) => isOsmPbfFileName(file.name));
        const cloudFiles = offer.unclaimed.filter((file) => isPointCloudFileName(file.name));
        const cityFiles: File[] = [];
        for (const file of offer.unclaimed) {
          const read = async (offset: number, length: number) =>
            new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
          const isCity =
            (await isCityModelFile(file.name, () => file.size, read)) ||
            (await isCityModelArchive(file.name, () => file.size, read, CITYJSON_MAX_BYTES));
          if (isCity) cityFiles.push(file);
        }
        const otherFiles = offer.unclaimed.filter(
          (file) =>
            !isOsmPbfFileName(file.name) &&
            !isPointCloudFileName(file.name) &&
            !cityFiles.includes(file),
        );
        await addPointClouds(cloudFiles.map((file) => ({ name: file.name, data: file })));
        const handledElsewhere =
          handledByPlugin || pbfFiles.length + cloudFiles.length + cityFiles.length > 0;
        if (cityFiles.length > 0) {
          const { importCityJsonDrops } =
            await import("../../components/layout/add-data/cityjson-add");
          const count = await importCityJsonDrops(
            cityFiles.map((file) => ({
              path: file.name,
              size: () => file.size,
              read: async (): Promise<string | Uint8Array> =>
                isZipName(file.name) ? new Uint8Array(await file.arrayBuffer()) : file.text(),
            })),
            { map: mapControllerRef.current, onError: setDropError, t, project: droppedOn },
          );
          setDropMessage(count > 0 ? t("toolbar.fileDrop.addedCityJsonLayers", { count }) : null);
        }

        for (const file of pbfFiles) {
          // Mirror the file-picker path's large-file guard (parsing a huge
          // extract can exhaust memory even off the main thread).
          if (file.size >= OSM_PBF_SIZE_WARN_BYTES) {
            const sizeMb = Math.round(file.size / (1024 * 1024));
            if (
              !window.confirm(t("toolbar.fileDrop.largeOsmPbfConfirm", { name: file.name, sizeMb }))
            ) {
              continue;
            }
          }
          setDropMessage(t("toolbar.fileDrop.parsing", { name: file.name }));
          let layers;
          try {
            layers = await loadOsmPbf(await file.arrayBuffer());
          } catch (err) {
            // Isolate per-file failures so one bad PBF doesn't abandon the rest
            // of the drop (including any co-dropped non-PBF files).
            setDropMessage(null);
            setDropError(
              err instanceof OsmPbfTooLargeError
                ? t("toolbar.error.osmPbfTooLarge")
                : t("toolbar.fileDrop.couldNotParse", {
                    name: file.name,
                    message: err instanceof Error ? err.message : String(err),
                  }),
            );
            continue;
          }
          const added = addOsmPbfLayers(
            addGeoJsonLayer,
            osmPbfBaseName(file.name),
            file.name,
            layers,
          );
          if (added > 0 && layers.bounds && shouldZoomToNewLayers()) {
            mapControllerRef.current?.fitBounds(layers.bounds);
          }
          setDropMessage(
            added > 0
              ? t("toolbar.fileDrop.addedOsmPbfLayers", { count: added, name: file.name })
              : t("toolbar.fileDrop.osmPbfNoFeatures", { name: file.name }),
          );
        }

        // Geotagged photos (JPEG/PNG/WebP/HEIC) become a single point layer of
        // their own; TIFF is left to the raster path. Handle them before the
        // vector/raster pipeline so a .jpg isn't sent to the DuckDB vector
        // loader (which would fail).
        const photoResult = await loadDroppedPhotoFiles(otherFiles);
        const photoCount = addDroppedPhotos(photoResult);
        // Surface a clear message when every dropped photo lacked GPS, so the
        // drop doesn't complete silently.
        if (photoResult && photoCount === 0 && photoResult.total > 0) {
          setDropError(t("addData.photos.errorNoGps", { count: photoResult.total }));
        }
        const restFiles = otherFiles.filter((file) => !isPhotoDropFileName(file.name));

        if (restFiles.length > 0) {
          if (useAppStore.getState().projectGeneration !== dropProjectGen) return;
          const rasterResult = await addDroppedRasters(loadDroppedRasterFiles(restFiles));
          if (useAppStore.getState().projectGeneration !== dropProjectGen) return;
          // Use the Add Data control so containers share its layer picker,
          // per-table source metadata, and grouped import behavior.
          let gpkgCancelled = false;
          const containers = await importGeoPackageDrops(restFiles, {
            readPath: readLocalFileBytes,
            addFile: async (file, sourcePath) => {
              const result = await addGeoPackageWithCrsGuard(
                createAppAPI(mapControllerRef),
                file,
                sourcePath,
                dropProjectGen,
              );
              if (result.cancelled) gpkgCancelled = true;
              return result.added;
            },
            onError: (name, error) => {
              if (useAppStore.getState().projectGeneration !== dropProjectGen) return;
              setDropError(`${name}: ${error instanceof Error ? error.message : String(error)}`);
            },
          });
          if (useAppStore.getState().projectGeneration !== dropProjectGen) return;
          let vectorCancelled = false;
          const importedLayers = await loadDroppedVectorFiles(containers.remaining, {
            onLargeDataset: (dataset) => {
              if (useAppStore.getState().projectGeneration !== dropProjectGen) {
                vectorCancelled = true;
                return false;
              }
              const accepted = confirmLargeVectorDataset(dataset);
              if (!accepted) vectorCancelled = true;
              return accepted;
            },
            onCrsTransform: async (sourceCrs, context) => {
              if (useAppStore.getState().projectGeneration !== dropProjectGen) {
                vectorCancelled = true;
                return { proceed: false, record: null };
              }
              const result = await confirmVectorCrsTransform(sourceCrs, context);
              if (!result.proceed) vectorCancelled = true;
              return result;
            },
          });
          if (useAppStore.getState().projectGeneration !== dropProjectGen) {
            cleanupStaleImportedLayers(importedLayers);
            return;
          }
          const anyCancelled = rasterResult.cancelled > 0 || vectorCancelled || gpkgCancelled;
          // Call finishDrop (which reports success or throws the empty-input
          // error) only when files produced something, or when no PBF, photo,
          // or user-cancelled items were present.
          if (
            importedLayers.length > 0 ||
            rasterResult.added > 0 ||
            containers.layerCount > 0 ||
            (!anyCancelled && !handledElsewhere && photoResult === null && containers.count === 0)
          ) {
            finishDrop(importedLayers, rasterResult.added, containers.layerCount);
          } else if (!handledElsewhere && photoResult === null) {
            setDropMessage(null);
          }
        }
      } catch (error) {
        if (useAppStore.getState().projectGeneration !== dropProjectGen) return;
        setDropMessage(null);
        setDropError(error instanceof Error ? error.message : t("toolbar.fileDrop.couldNotImport"));
      } finally {
        clearDropMessageLater();
      }
    },
    [
      addPointClouds,
      clearDropMessageLater,
      finishDrop,
      addDroppedRasters,
      addDroppedPhotos,
      addGeoJsonLayer,
      deploymentCapabilities,
      dropDisabled,
      t,
      mapControllerRef,
      projectFilesRef,
      setCrsWarning,
      setDropError,
      setDropMessage,
    ],
  );

  // Escape hatch for a drop overlay that outlived its drag (issue #1664).
  //
  // The overlay is driven by one boolean fed from two places: the webview drag
  // handlers above (balanced by dragDepthRef) and, on desktop, Tauri's native
  // onDragDropEvent (no counter at all, since the OS reports enter/leave/drop
  // directly). Either feed can strand it. A native "leave" that never arrives
  // — which is what a modal native file dialog opening mid-drag produces on
  // WebKitGTK — leaves the flag set with nothing left to clear it, and an
  // unbalanced webview enter/leave pair leaves dragDepthRef above zero, which
  // has the same effect. The result is an overlay covering the map until the
  // user happens to drag another file across the window.
  //
  // Rather than guess at every way the OS can swallow an event, recover on a
  // pointer button, which cannot occur while a real drag is in progress: HTML
  // drag-and-drop suppresses mouse events and a native drag holds an OS pointer
  // grab. Escape is a separate, conventional request to cancel either the
  // stranded overlay or a genuine drag.
  useEffect(() => {
    if (!isDraggingFiles) return;

    const clear = () => {
      dragDepthRef.current = 0;
      setIsDraggingFiles(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      // Escape is the one the reporter reached for first; any key would do, but
      // limiting it keeps typing in a panel from silently cancelling feedback
      // for a drag that is genuinely still running.
      if (event.key === "Escape") clear();
    };

    // Capture phase, not bubble: several controls in the app stop propagation
    // on these events before they reach window (startLayerPanelResize below is
    // one, and a focused Radix dialog handles its own Escape), which would
    // silently defeat the recovery for exactly the interaction the user is most
    // likely to try first. Capturing on window runs before any of them.
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", clear, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", clear, true);
    };
  }, [isDraggingFiles]);

  return { handleDragEnter, handleDragLeave, handleDragOver, handleDrop, isDraggingFiles };
}

import { useAppStore, withoutHistory, type GeoLibreProject } from "@geolibre/core";
import { addArcGISLayer } from "@geolibre/plugins/arcgis-layer";
import { fetchPortalUser } from "@geolibre/plugins/arcgis-portal-api";
import { useCallback, useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MapControllerRef } from "../../components/layout/toolbar/constants";
import { arcgisLayerTokenProvider } from "../../lib/arcgis-oauth";
import { cachedOrgIdLookup } from "../../lib/arcgis-project-services";
import type { ArcgisWorkspaceRepairSession } from "../../lib/arcgis-workspace-repair";
import { confirmDiscardAttributeDrafts } from "../../lib/attribute-draft-guard";
import { IS_MAS_BUILD } from "../../lib/build-flags";
import { listFileGeodatabaseLayers, readFileGeodatabaseLayer } from "../../lib/file-gdb";
import { fileBaseName } from "../../lib/file-io/paths";
import { dismissNotification, notify } from "../../lib/notify";
import { startProjectImportSession } from "../../lib/project-import-session";
import { readQgisSnapshotTable } from "../../lib/qgis-form-tables";
import {
  loadArcgisGeodatabaseImporter,
  loadArcgisImporter,
  loadOrNotify,
  loadQgisImporter,
} from "../../lib/project-importers";
import type {
  QgisFormImportNote,
  QgisProjectImportWarning,
  QgisStyleImportNote,
} from "../../lib/qgis-project-import";
import { readLocalVectorFeatures } from "../../lib/restore-local-layers";
import { startGeoLibreSidecar } from "../../lib/sidecar";
import {
  isHttpUrl,
  isTauri,
  loadDroppedRasterPaths,
  openArcgisProjectFile,
  openQgisProjectFile,
} from "../../lib/tauri-io";
import { routeWmsLayerThroughNativeProtocol } from "../../lib/xyz-url";
import { useArcgisImportReport } from "../useArcgisImportReport";
import { createAppAPI } from "../usePlugins";
import {
  addImportedProjectRaster,
  importedFeatureServiceOptions,
  importedProjectMapReady,
} from "./import-helpers";
import type { ArcgisMapPrompt } from "./types";

export interface ExternalProjectImportsDeps {
  mapControllerRef: MapControllerRef;
  loadProject: (
    project: GeoLibreProject,
    path: string | null,
    options?: { trustBasemap?: boolean },
  ) => void;
  setActionError: (message: string | null) => void;
  projectGeneration: number;
  confirmUnsavedChanges?: () => Promise<boolean>;
}

/**
 * Owns QGIS (.qgs/.qgz) and ArcGIS Pro (.aprx) external project import state
 * and handlers, extracted from `useProjectFileActions`.
 */
export function useExternalProjectImports({
  mapControllerRef,
  loadProject,
  setActionError,
  projectGeneration,
  confirmUnsavedChanges,
}: ExternalProjectImportsDeps) {
  const { t } = useTranslation();
  const [qgisImportWarnings, setQgisImportWarnings] = useState<QgisProjectImportWarning[] | null>(
    null,
  );
  const [qgisImportFormNotes, setQgisImportFormNotes] = useState<QgisFormImportNote[] | null>(null);
  const [qgisImportStyleNotes, setQgisImportStyleNotes] = useState<QgisStyleImportNote[] | null>(
    null,
  );
  const arcgisImportReport = useArcgisImportReport(setActionError);
  const [arcgisMapPrompt, setArcgisMapPrompt] = useState<ArcgisMapPrompt | null>(null);

  const settleArcgisMapPrompt = useCallback(
    (prompt: ArcgisMapPrompt | null, index: number | null) => {
      prompt?.resolve(index);
      setArcgisMapPrompt(null);
    },
    [],
  );

  useLayoutEffect(() => {
    if (arcgisMapPrompt && arcgisMapPrompt.projectGeneration !== projectGeneration) {
      settleArcgisMapPrompt(arcgisMapPrompt, null);
    }
  }, [arcgisMapPrompt, projectGeneration, settleArcgisMapPrompt]);

  const handleImportQgisProject = async () => {
    // Started before the file is read: the reads below can outlast the user
    // opening something else, and loading the import then would replace the
    // project they just opened.
    const session = startProjectImportSession();
    try {
      const result = await openQgisProjectFile();
      if (!result || session.superseded()) return;
      // Loaded after the file is picked: a browser opens the picker only
      // right after the click.
      const importer = await loadOrNotify(loadQgisImporter);
      if (!importer || session.superseded()) return;
      const {
        importQgisProject,
        materializeQgisFormRelations,
        materializeQgisRemoteLayers,
        qgisRemoteFetch,
        readQgisRemoteVector,
      } = importer;
      const imported = await materializeQgisRemoteLayers(
        importQgisProject(result.data, result.path),
        qgisRemoteFetch,
        readQgisRemoteVector,
      );
      // WMS layers fetch through the desktop app's CORS-exempt client, as
      // those added from Add Data do.
      imported.project.layers = imported.project.layers.map(routeWmsLayerThroughNativeProtocol);
      if (!isTauri()) {
        const unavailableLayerIds = new Set<string>();
        for (const layer of imported.project.layers) {
          if (layer.sourcePath && !isHttpUrl(layer.sourcePath)) {
            unavailableLayerIds.add(layer.id);
            imported.warnings.push({
              layerName: layer.name,
              reason: "browser-local-file",
            });
          }
        }
        imported.project.layers = imported.project.layers.filter(
          (layer) => !unavailableLayerIds.has(layer.id),
        );
        const usedGroupIds = new Set(
          imported.project.layers.flatMap((layer) => (layer.groupId ? [layer.groupId] : [])),
        );
        imported.project.layerGroups = imported.project.layerGroups?.filter((group) =>
          usedGroupIds.has(group.id),
        );
        for (const raster of imported.rasters) {
          imported.warnings.push({
            layerName: raster.name,
            reason: "browser-local-raster",
          });
        }
        // Those layers are gone, and so is any way to read a lookup table off
        // disk; a note about a form nobody can open would only be noise.
        const keptNames = new Set(imported.project.layers.map((layer) => layer.name));
        imported.formNotes = imported.formNotes.filter((note) => keptNames.has(note.layerName));
        imported.styleNotes = imported.styleNotes.filter((note) => keptNames.has(note.layerName));
        imported.formRelations = imported.formRelations.filter((relation) =>
          imported.project.layers.some((layer) => layer.id === relation.layerId),
        );
      }
      // Dropdowns that list another table's rows are filled in before the
      // project loads, so the form is complete the first time it opens.
      // A remote layer that failed to load is gone from the project by now;
      // notes about it would describe a layer the user cannot see.
      const loadedNames = new Set(imported.project.layers.map((layer) => layer.name));
      imported.formNotes = imported.formNotes.filter((note) => loadedNames.has(note.layerName));
      imported.styleNotes = imported.styleNotes.filter((note) => loadedNames.has(note.layerName));
      await materializeQgisFormRelations(imported, readQgisSnapshotTable);
      if (session.superseded()) return;
      if (confirmUnsavedChanges && !(await confirmUnsavedChanges())) return;
      if (session.superseded() || !confirmDiscardAttributeDrafts()) return;
      const mapReady = importedProjectMapReady(
        mapControllerRef,
        useAppStore.getState().basemapStyleUrl !== imported.project.basemapStyleUrl,
        session.signal,
      );
      if (!session.replaceProject(() => loadProject(imported.project, null))) return;
      if (isTauri()) {
        await mapReady;
        if (session.superseded()) return;
        const app = createAppAPI(mapControllerRef);
        for (const raster of imported.rasters) {
          if (session.superseded()) return;
          try {
            const [loaded] = await loadDroppedRasterPaths([raster.sourcePath], {
              importProjectPath: result.path,
            });
            if (!loaded) throw new Error("Unsupported raster path");
            await addImportedProjectRaster(
              app,
              loaded.source,
              {
                name: raster.name,
                localPath: raster.sourcePath,
                // The Tauri/WebKitGTK WASM backend can stall when its first
                // source is created immediately after a project style load.
                // GPU renders this local COG directly and preserves the imported
                // QGIS ramp, so use the verified backend for project imports.
                defaults: { engine: "maplibre-gl-raster" },
                state: {
                  ...raster.state,
                  visible: raster.visible,
                  opacity: raster.opacity,
                },
                beforeId: raster.beforeId,
                zoomTo: false,
              },
              raster.groupId,
              session,
            );
          } catch (error) {
            if (session.superseded()) return;
            console.error(`Failed to import QGIS raster "${raster.name}"`, error);
            imported.warnings.push({
              layerName: raster.name,
              reason: "format",
            });
          }
        }
      }
      // Neither marked changed nor reported once another project replaced it.
      if (session.superseded()) return;
      useAppStore.setState({ isDirty: true });
      setQgisImportWarnings(imported.warnings.length > 0 ? imported.warnings : null);
      setQgisImportFormNotes(imported.formNotes.length > 0 ? imported.formNotes : null);
      setQgisImportStyleNotes(imported.styleNotes.length > 0 ? imported.styleNotes : null);
    } catch (error) {
      if (session.superseded()) return;
      console.error("Failed to import QGIS project", error);
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotImportQgisProject"),
      );
    } finally {
      session.dispose();
    }
  };

  const handleImportArcgisProject = async () => {
    // Started before the file is read, so a project opened while the read (or
    // the map choice) is still pending supersedes the import too.
    const session = startProjectImportSession();
    try {
      const result = await openArcgisProjectFile();
      if (!result || session.superseded()) return;
      // Loaded after the file is picked, as for QGIS.
      const importer = await loadOrNotify(loadArcgisImporter);
      if (!importer || session.superseded()) return;
      const {
        arcgisRepairGroups,
        dropArcgisImportLayers,
        loadArcgisFolderLayers,
        pruneArcgisImportGroups,
        readArcgisProject,
      } = importer;
      // Only the desktop build can read a File Geodatabase, through the Python
      // sidecar the Mac App Store build compiles out; elsewhere the importer
      // keeps reporting those layers as unsupported.
      const reader = readArcgisProject(result.data, result.path, {
        readFileGeodatabase: isTauri() && !IS_MAS_BUILD,
      });
      // One GeoLibre project holds one map, so a project with several 2D maps
      // asks which to bring across rather than silently taking the first.
      let mapIndex = 0;
      if (reader.maps.length > 1) {
        const chosen = await new Promise<number | null>((resolve) =>
          setArcgisMapPrompt({
            projectGeneration: useAppStore.getState().projectGeneration,
            fileName: fileBaseName(result.path),
            maps: reader.maps,
            resolve,
          }),
        );
        if (chosen === null) return;
        mapIndex = chosen;
      }
      // Only the chosen map's File Geodatabase layers are listed, so the
      // sidecar reads below never touch another map's data.
      const imported = reader.importMap(mapIndex);
      if (!isTauri()) {
        // The browser build can read neither local files nor rasters (which
        // are always local). Services still load, so they stay.
        const unavailable = [
          ...imported.project.layers.filter(
            (layer) => layer.sourcePath && !isHttpUrl(layer.sourcePath),
          ),
          ...imported.rasters,
        ];
        // Nor can it locate a moved folder: layers kept for that are left out
        // (their network-path warnings stay), and so are groups only they used.
        // Their symbology notes go with them: the layers will not be shown.
        const unresolved = new Set(imported.repair.unresolvedLayers.map((layer) => layer.id));
        imported.warnings = imported.warnings.filter(
          (warning) =>
            !warning.symbologyIssue || !warning.layerId || !unresolved.has(warning.layerId),
        );
        imported.repair.unresolvedLayers = [];
        dropArcgisImportLayers(imported, new Set(unavailable.map((item) => item.id)));
        pruneArcgisImportGroups(imported);
        for (const item of unavailable) {
          imported.warnings.push({ layerName: item.name, reason: "browser-local-file" });
        }
      }
      // Read before the project loads, so a feature class that cannot be read
      // is dropped (with its now-empty groups) rather than left as an empty
      // layer, and the rest keep their table-of-contents order.
      //
      // The discard-drafts question comes before those reads, and before the
      // folder-layer reads below (both can take minutes), rather than after
      // them. `approvedDrafts` holds the drafts object the user agreed to
      // discard; the store replaces it on every edit, so the check after the
      // reads asks again only if the drafts changed meanwhile. With nothing to
      // read it stays undefined, which never matches, and the question is
      // asked once as before.
      const folderLayerCount = isTauri()
        ? imported.project.layers.filter(
            (layer) => layer.sourcePath && imported.repair.folderSources.has(layer.id),
          ).length
        : 0;
      let approvedDrafts: object | undefined;
      if (
        (imported.fileGeodatabaseLayers.length > 0 || folderLayerCount > 0) &&
        !session.superseded()
      ) {
        if (!confirmDiscardAttributeDrafts()) return;
        approvedDrafts = useAppStore.getState().ui.attributeTableDrafts;
      }
      if (imported.fileGeodatabaseLayers.length > 0 && !session.superseded()) {
        const geodatabases = await loadOrNotify(loadArcgisGeodatabaseImporter);
        if (!geodatabases || session.superseded()) return;
        // One sidecar job per layer, each a second or more, so say what the
        // wait is for rather than leaving the menu apparently idle.
        const progressId = notify.info(
          t("toolbar.item.arcgisImportReadingGdb", {
            count: imported.fileGeodatabaseLayers.length,
          }),
          // Its own key: an abandoned import showing the same text would
          // otherwise share this notice, and dismiss it when it finishes.
          { durationMs: null, dedupeKey: `arcgis-gdb-read:${crypto.randomUUID()}` },
        );
        try {
          await geodatabases.loadArcgisFileGeodatabaseLayers(
            imported,
            {
              start: startGeoLibreSidecar,
              listLayers: listFileGeodatabaseLayers,
              readLayer: (gdbPath, featureClass, signal) =>
                readFileGeodatabaseLayer(gdbPath, featureClass, undefined, signal),
            },
            session.signal,
          );
        } finally {
          dismissNotification(progressId);
        }
      }
      // Folder-backed layers are read before the project loads too, so a file
      // that is not where the project says is reported with a Locate folder
      // instead of appearing and then being dropped by the reopen restore.
      let pending: ArcgisWorkspaceRepairSession["pending"] | null = null;
      if (isTauri() && !session.superseded()) {
        // A project with many shapefiles can take a while to read; say so,
        // as the geodatabase reads above do.
        const progressId =
          folderLayerCount > 0
            ? notify.info(t("toolbar.item.arcgisImportReadingFiles", { count: folderLayerCount }), {
                durationMs: null,
                dedupeKey: `arcgis-folder-read:${crypto.randomUUID()}`,
              })
            : null;
        try {
          pending = await loadArcgisFolderLayers(imported, result.path, readLocalVectorFeatures);
        } finally {
          if (progressId !== null) dismissNotification(progressId);
        }
      }
      if (session.superseded()) return;
      if (confirmUnsavedChanges && !(await confirmUnsavedChanges())) return;
      if (session.superseded()) return;
      if (
        useAppStore.getState().ui.attributeTableDrafts !== approvedDrafts &&
        !confirmDiscardAttributeDrafts()
      ) {
        return;
      }
      const mapReady = importedProjectMapReady(
        mapControllerRef,
        useAppStore.getState().basemapStyleUrl !== imported.project.basemapStyleUrl,
        session.signal,
      );
      if (!session.replaceProject(() => loadProject(imported.project, null))) return;
      await mapReady;
      if (session.superseded()) return;
      const app = createAppAPI(mapControllerRef);
      // Store id of every imported item that made it into the store, by import
      // id: project layers keep theirs, rasters and services get new ones as
      // they are added. Anything that failed stays out of the final order.
      const storeIds = new Map(imported.project.layers.map((layer) => [layer.id, layer.id]));
      if (isTauri()) {
        for (const raster of imported.rasters) {
          if (session.superseded()) return;
          try {
            const [loaded] = await loadDroppedRasterPaths([raster.sourcePath], {
              importProjectPath: result.path,
            });
            if (!loaded) throw new Error("Unsupported raster path");
            const rasterLayerId = await addImportedProjectRaster(
              app,
              loaded.source,
              {
                name: raster.name,
                localPath: raster.sourcePath,
                defaults: { engine: "maplibre-gl-raster" },
                state: { visible: raster.visible, opacity: raster.opacity },
                zoomTo: false,
              },
              raster.groupId,
              session,
            );
            if (rasterLayerId) storeIds.set(raster.id, rasterLayerId);
          } catch (error) {
            if (session.superseded()) return;
            console.error(`Failed to import ArcGIS raster "${raster.name}"`, error);
            imported.warnings.push({
              layerName: raster.name,
              reason: "format",
            });
          }
        }
      }
      // One organisation lookup per portal and token for the whole import.
      const orgId = cachedOrgIdLookup((portal, token) =>
        fetchPortalUser(portal, token).then((user) => user.orgId),
      );
      for (const service of imported.services) {
        if (session.superseded()) return;
        try {
          const serviceLayerId = await addArcGISLayer(app, {
            ...(service.kind === "feature"
              ? await importedFeatureServiceOptions(service, (key) => t(key), orgId)
              : { itemId: service.itemId, layerType: "vector-tile", sourceType: "portal-item" }),
            name: service.name,
            // The project's saved extent was applied by loadProject above, and
            // this runs after it. Without the opt-out, each imported service
            // would fit the map to its own bounds and throw that extent away.
            zoomTo: false,
            // Adds nothing once another project has replaced this one.
            signal: session.signal,
          });
          // The add can land just before another project replaces this one;
          // grouping or hiding it then would edit the replacement.
          if (session.superseded()) return;
          storeIds.set(service.id, serviceLayerId);
          const store = useAppStore.getState();
          if (service.groupId) store.moveLayerToGroup(serviceLayerId, service.groupId);
          if (!service.visible) store.setLayerVisibility(serviceLayerId, false);
          if (service.kind === "feature") {
            store.setLayerOpacity(serviceLayerId, service.opacity);
            const added = useAppStore
              .getState()
              .layers.find((layer) => layer.id === serviceLayerId);
            if (added) {
              store.updateLayer(serviceLayerId, {
                metadata: {
                  ...added.metadata,
                  importedFrom: "arcgis-pro",
                  ...(service.arcgisLayerUri ? { arcgisLayerUri: service.arcgisLayerUri } : {}),
                },
              });
            }
          }
        } catch (error) {
          if (session.superseded()) return;
          console.error(`Failed to import ArcGIS service "${service.name}"`, error);
          imported.warnings.push({
            layerName: service.name,
            reason: service.kind === "feature" ? "service-unavailable" : "service",
          });
        }
      }
      // Neither reordered, marked changed nor reported once another project
      // replaced it.
      if (session.superseded()) return;
      // Rasters and services were each added on top of the stack; put the
      // import back in ArcGIS Pro's drawing order. Part of the import, not an
      // edit of the user's, so no undo step of its own.
      const order = imported.layerOrder.flatMap((id) => storeIds.get(id) ?? []);
      withoutHistory(() => useAppStore.getState().applyLayerOrder(order));
      useAppStore.setState({ isDirty: true });
      const repair = pending && {
        projectPath: result.path,
        order: imported.layerOrder,
        storeIds,
        pending,
        projectLoadCount: useAppStore.getState().projectLoadCount,
      };
      arcgisImportReport.show(imported.warnings, repair, repair ? arcgisRepairGroups(repair) : []);
    } catch (error) {
      if (session.superseded()) return;
      console.error("Failed to import ArcGIS project", error);
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotImportArcgisProject"),
      );
    } finally {
      session.dispose();
    }
  };

  return {
    qgisImportWarnings,
    setQgisImportWarnings,
    qgisImportFormNotes,
    setQgisImportFormNotes,
    qgisImportStyleNotes,
    setQgisImportStyleNotes,
    arcgisImportReport,
    arcgisMapPrompt,
    settleArcgisMapPrompt: (index: number | null) => settleArcgisMapPrompt(arcgisMapPrompt, index),
    handleImportQgisProject,
    handleImportArcgisProject,
  };
}

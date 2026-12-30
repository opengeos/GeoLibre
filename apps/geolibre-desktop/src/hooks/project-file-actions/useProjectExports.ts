import {
  DEFAULT_PROJECT_NAME,
  extractLayerStyleEntries,
  serializeLayerStylesFile,
  serializeLayersFile,
  useAppStore,
  type GeoLibreProject,
} from "@geolibre/core";
import { type MutableRefObject, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MapControllerRef } from "../../components/layout/toolbar/constants";
import {
  saveGeojsonCopiesToDirectory,
  saveLayerEditsBatch,
  type BatchLayerSaveItemResult,
} from "../../lib/batch-layer-save";
import { ensureHtmlFileName, ensureJsonFileName, ensureZipFileName } from "../../lib/file-names";
import {
  buildGeojsonZipArchive,
  buildProjectGeojsonZipSlug,
  collectGeojsonLayersForExport,
  isExportDataAllowed,
} from "../../lib/geojson-zip-export";
import { buildProjectHtml, viewerChromeParams } from "../../lib/html-export";
import { isLayersPanelCollapsed } from "../../lib/layer-panel-collapse";
import { pickLayerStylesFile } from "../../lib/layer-style-files";
import { notify } from "../../lib/notify";
import {
  exportPortableSnapshot,
  PortableSnapshotError,
  portableSnapshotFolderName,
} from "../../lib/file-io/portable-snapshot";
import { desktopPortableSnapshotIo } from "../../lib/file-io/portable-snapshot-desktop";
import { joinLocalPath } from "../../lib/file-io/paths";
import { isTauri } from "../../lib/is-tauri";
import { APP_VERSION } from "../../lib/updates";
import { APP_LAYERS_FILE_HOST, buildLayersFileContent } from "../../lib/startup-layers";
import {
  browserSaveFallsBackToDownload,
  pickLocalDirectory,
  saveBinaryFileWithFallback,
  saveTextFileWithFallback,
} from "../../lib/tauri-io";
import type { LayerStyleImportResult, SaveNamePrompt } from "./types";

export interface ProjectExportsDeps {
  mapControllerRef: MapControllerRef;
  projectGeneration: number;
  isSavingRef: MutableRefObject<boolean>;
  isBatchSavingLayersRef: MutableRefObject<boolean>;
  runSerializedLayerWrite: <T>(task: () => Promise<T>) => Promise<T>;
  askSaveName: (
    initial: string,
    copy: Pick<SaveNamePrompt, "title" | "description" | "label" | "placeholder">,
    promptProjectGeneration: number,
  ) => Promise<string | null>;
  buildEmbeddedProject: (
    nameOverride?: string,
  ) => Promise<{ project: GeoLibreProject; defaultProjectName: string }>;
  /**
   * The project as Save writes it after the local sources are current: edited
   * features embedded, local files as references (the portable snapshot copies
   * them itself), credentials stripped and counted. Null when another project
   * was opened meanwhile.
   */
  buildProjectForSnapshot: () => Promise<{
    project: GeoLibreProject;
    defaultProjectName: string;
    redactedCredentials: number;
  } | null>;
  setActionError: (message: string | null) => void;
}

/**
 * Owns project/layer export actions (HTML, layer styles, layers JSON, GeoJSON
 * ZIP, batch layer edits write-back, folder copies) and layer-style import,
 * extracted from `useProjectFileActions`.
 */
export function useProjectExports({
  mapControllerRef,
  projectGeneration,
  isSavingRef,
  isBatchSavingLayersRef,
  runSerializedLayerWrite,
  askSaveName,
  buildEmbeddedProject,
  buildProjectForSnapshot,
  setActionError,
}: ProjectExportsDeps) {
  const { t } = useTranslation();
  const [layerStyleImportResult, setLayerStyleImportResult] =
    useState<LayerStyleImportResult | null>(null);
  const [saveLayerEditsDialogOpen, setSaveLayerEditsDialogOpen] = useState(false);
  const [exportingEditedCopiesZip, setExportingEditedCopiesZip] = useState(false);
  const isExportingEditedCopiesZipRef = useRef(false);

  useLayoutEffect(() => {
    setSaveLayerEditsDialogOpen(false);
  }, [projectGeneration]);

  // Export the current project as a standalone interactive HTML page (#821).
  // Shares saveProject's guard so a double-click can't open two save dialogs.
  const handleExportHtml = async (): Promise<boolean> => {
    if (isSavingRef.current) return false;
    isSavingRef.current = true;
    try {
      const exportProjectGeneration = useAppStore.getState().projectGeneration;
      // Derive the default file name from the project name in the store first,
      // without materializing embedded data, so the prompt can appear right away
      // and a cancel discards no work. This snapshot is passed to
      // buildEmbeddedProject as the name override below, so the file-name slug
      // and the HTML title stay consistent even if the project is renamed while
      // the name prompt is open.
      const projectName = useAppStore.getState().projectName.trim() || DEFAULT_PROJECT_NAME;
      const slug =
        projectName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "") || "geolibre-map";
      // Browsers without the File System Access save picker (Firefox, Safari)
      // would otherwise download immediately under the generated name, with no
      // chance to rename the file (issue #991). Prompt for the name first;
      // desktop and Chromium hosts get a native save dialog from
      // saveTextFileWithFallback below instead.
      let defaultName = `${slug}.html`;
      if (browserSaveFallsBackToDownload()) {
        const chosen = await askSaveName(
          defaultName,
          {
            title: t("toolbar.item.exportHtmlAsTitle"),
            description: t("toolbar.item.exportHtmlAsDesc"),
            label: t("toolbar.item.exportHtmlFileName"),
            placeholder: t("toolbar.item.exportHtmlFileNamePlaceholder"),
          },
          exportProjectGeneration,
        );
        if (chosen === null) return false;
        defaultName = ensureHtmlFileName(chosen, slug);
      }
      // Only now embed local vector data (self-contained, like Share): this can
      // be costly on a project with many local layers, so it runs after the user
      // has committed to the export rather than before the prompt. Reuse the
      // name snapshot so the title matches the slug computed above. Credentials
      // serve no purpose in a static viewer and are removed inside
      // buildProjectHtml, which runs the central redaction pass.
      const { project, defaultProjectName } = await buildEmbeddedProject(projectName);
      if (useAppStore.getState().projectGeneration !== exportProjectGeneration) return false;
      const html = buildProjectHtml({
        project,
        title: defaultProjectName,
        // Open the export with this app's chrome: its layout flags, theme,
        // and a collapsed Layers panel (#2764).
        viewerParams: viewerChromeParams(window.location.search, {
          themeMode: document.documentElement.classList.contains("dark") ? "dark" : "light",
          layersCollapsed: isLayersPanelCollapsed(),
        }),
      });
      // Returns null when the user cancels the save dialog; report that as a
      // no-op rather than a successful export.
      const savedPath = await saveTextFileWithFallback(html, {
        defaultName,
        filters: [{ name: t("toolbar.item.htmlFile"), extensions: ["html"] }],
        browserTypes: [
          {
            description: t("toolbar.item.htmlFile"),
            accept: { "text/html": [".html"] },
          },
        ],
        mimeType: "text/html",
      });
      return savedPath !== null;
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotExportHtml"),
      );
      return false;
    } finally {
      isSavingRef.current = false;
    }
  };

  // Export the project as a lightweight page that draws it with MapLibre GL JS
  // directly, without loading the GeoLibre app (#3813). Same guard, name prompt
  // and save flow as Export as HTML.
  const handleExportLightweightHtml = async (): Promise<boolean> => {
    if (isSavingRef.current) return false;
    isSavingRef.current = true;
    try {
      const exportProjectGeneration = useAppStore.getState().projectGeneration;
      const projectName = useAppStore.getState().projectName.trim() || DEFAULT_PROJECT_NAME;
      const slug =
        projectName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "") || "geolibre-map";
      let defaultName = `${slug}.html`;
      if (browserSaveFallsBackToDownload()) {
        const chosen = await askSaveName(
          defaultName,
          {
            title: t("toolbar.item.exportLightweightHtmlAsTitle"),
            description: t("toolbar.item.exportHtmlAsDesc"),
            label: t("toolbar.item.exportHtmlFileName"),
            placeholder: t("toolbar.item.exportHtmlFileNamePlaceholder"),
          },
          exportProjectGeneration,
        );
        if (chosen === null) return false;
        defaultName = ensureHtmlFileName(chosen, slug);
      }
      const { buildProjectLightweightHtml } = await import("../../lib/lightweight-html-project");
      if (useAppStore.getState().projectGeneration !== exportProjectGeneration) return false;
      const { project, defaultProjectName } = await buildEmbeddedProject(projectName);
      if (useAppStore.getState().projectGeneration !== exportProjectGeneration) return false;
      const { html, skippedLayers, unclusteredLayers } = await buildProjectLightweightHtml(
        project,
        defaultProjectName,
      );
      const savedPath = await saveTextFileWithFallback(html, {
        defaultName,
        filters: [{ name: t("toolbar.item.htmlFile"), extensions: ["html"] }],
        browserTypes: [
          {
            description: t("toolbar.item.htmlFile"),
            accept: { "text/html": [".html"] },
          },
        ],
        mimeType: "text/html",
      });
      if (savedPath === null) return false;
      if (skippedLayers.length > 0) {
        notify.warning(
          t("toolbar.item.lightweightHtmlSkipped", { names: skippedLayers.join(", ") }),
        );
      }
      if (unclusteredLayers.length > 0) {
        notify.warning(
          t("toolbar.item.lightweightHtmlUnclustered", { names: unclusteredLayers.join(", ") }),
        );
      }
      return true;
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotExportHtml"),
      );
      return false;
    } finally {
      isSavingRef.current = false;
    }
  };

  // Write every layer's style to one JSON file, keyed by layer name, for
  // Import Layer Styles or the Startup setting to apply to another project.
  const handleExportLayerStyles = async (): Promise<boolean> => {
    if (isSavingRef.current) return false;
    const entries = extractLayerStyleEntries(useAppStore.getState().layers);
    if (entries.length === 0) {
      setActionError(t("toolbar.error.noLayerStylesToExport"));
      return false;
    }
    isSavingRef.current = true;
    try {
      const exportProjectGeneration = useAppStore.getState().projectGeneration;
      const projectName = useAppStore.getState().projectName.trim() || DEFAULT_PROJECT_NAME;
      const slug = `${
        projectName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "") || "geolibre-map"
      }-styles`;
      let defaultName = `${slug}.json`;
      // Same name prompt as Export HTML, for browsers that would otherwise
      // download straight away under the generated name (issue #991).
      if (browserSaveFallsBackToDownload()) {
        const chosen = await askSaveName(
          defaultName,
          {
            title: t("toolbar.item.exportLayerStylesAsTitle"),
            description: t("toolbar.item.exportLayerStylesAsDesc"),
            label: t("toolbar.item.exportLayerStylesFileName"),
            placeholder: t("toolbar.item.exportLayerStylesFileNamePlaceholder"),
          },
          exportProjectGeneration,
        );
        if (chosen === null) return false;
        defaultName = ensureJsonFileName(chosen, slug);
      }
      // Don't write a project that is no longer open. Checked before the write,
      // not after it: the save picker writes as it closes, so a later check
      // would report a failure for a file already on disk. A switch while the
      // native picker itself is open still saves the styles as they were when
      // the user chose Export, which is what they asked for.
      if (useAppStore.getState().projectGeneration !== exportProjectGeneration) return false;
      const savedPath = await saveTextFileWithFallback(serializeLayerStylesFile(entries), {
        defaultName,
        filters: [{ name: t("toolbar.item.layerStylesFile"), extensions: ["json"] }],
        browserTypes: [
          {
            description: t("toolbar.item.layerStylesFile"),
            accept: { "application/json": [".json"] },
          },
        ],
        mimeType: "application/json",
      });
      return savedPath !== null;
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotExportLayerStyles"),
      );
      return false;
    } finally {
      isSavingRef.current = false;
    }
  };

  // Write the project's layers to a layers file: references to their data
  // (URLs and local paths) with their styling, for the Startup setting that
  // adds them to every new project. Layers whose data lives only in the app
  // are left out, and the user is told which.
  const handleExportLayers = async (): Promise<boolean> => {
    if (isSavingRef.current) return false;
    const build = buildLayersFileContent(APP_LAYERS_FILE_HOST);
    if (build.content.layers.length === 0) {
      setActionError(
        build.skipped.length > 0
          ? t("toolbar.error.noReferencedLayersToExport")
          : t("toolbar.error.noLayersToExport"),
      );
      return false;
    }
    isSavingRef.current = true;
    try {
      const exportProjectGeneration = useAppStore.getState().projectGeneration;
      const projectName = useAppStore.getState().projectName.trim() || DEFAULT_PROJECT_NAME;
      const slug = `${
        projectName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "") || "geolibre-map"
      }-layers`;
      let defaultName = `${slug}.json`;
      if (browserSaveFallsBackToDownload()) {
        const chosen = await askSaveName(
          defaultName,
          {
            title: t("toolbar.item.exportLayersAsTitle"),
            description: t("toolbar.item.exportLayersAsDesc"),
            label: t("toolbar.item.exportLayersFileName"),
            placeholder: t("toolbar.item.exportLayersFileNamePlaceholder"),
          },
          exportProjectGeneration,
        );
        if (chosen === null) return false;
        defaultName = ensureJsonFileName(chosen, slug);
      }
      // Same rule as Export Layer Styles: never write a project no longer open.
      if (useAppStore.getState().projectGeneration !== exportProjectGeneration) return false;
      const savedPath = await saveTextFileWithFallback(serializeLayersFile(build.content), {
        defaultName,
        filters: [{ name: t("toolbar.item.layersFile"), extensions: ["json"] }],
        browserTypes: [
          {
            description: t("toolbar.item.layersFile"),
            accept: { "application/json": [".json"] },
          },
        ],
        mimeType: "application/json",
      });
      if (savedPath === null) return false;
      if (build.skipped.length > 0) {
        notify.warning(
          t("toolbar.item.layersExportSkipped", {
            count: build.skipped.length,
            names: build.skipped.join(", "),
          }),
          { dedupeKey: "export-layers-skipped" },
        );
      }
      if (build.redactedCount > 0) {
        notify.info(t("toolbar.item.layersExportRedacted", { count: build.redactedCount }), {
          dedupeKey: "export-layers-redacted",
        });
      }
      return true;
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotExportLayers"),
      );
      return false;
    } finally {
      isSavingRef.current = false;
    }
  };

  // Shared core for exporting GeoJSON layers into one `.zip` archive (issue #3528).
  const runExportGeojsonZip = async (options?: {
    layerIds?: ReadonlySet<string>;
    skipNamePrompt?: boolean;
  }): Promise<boolean> => {
    if (!isExportDataAllowed()) return false;
    const exportProjectGeneration = useAppStore.getState().projectGeneration;
    const collected = await collectGeojsonLayersForExport(
      useAppStore.getState().layers,
      mapControllerRef.current?.getMap() ?? undefined,
      { layerIds: options?.layerIds, projectGeneration: exportProjectGeneration },
    );
    if (collected.aborted || useAppStore.getState().projectGeneration !== exportProjectGeneration) {
      return false;
    }
    if (collected.items.length === 0) {
      setActionError(
        collected.blockedDraftLayers.length > 0
          ? t("toolbar.item.geojsonZipBlockedDrafts", {
              count: collected.blockedDraftLayers.length,
              names: collected.blockedDraftLayers.join(", "),
            })
          : t("toolbar.error.noGeojsonLayersToExport"),
      );
      return false;
    }
    const slug = buildProjectGeojsonZipSlug(useAppStore.getState().projectName);
    let defaultName = `${slug}.zip`;
    if (!options?.skipNamePrompt && browserSaveFallsBackToDownload()) {
      const chosen = await askSaveName(
        defaultName,
        {
          title: t("toolbar.item.exportGeojsonZipAsTitle"),
          description: t("toolbar.item.exportGeojsonZipAsDesc"),
          label: t("toolbar.item.exportGeojsonZipFileName"),
          placeholder: t("toolbar.item.exportGeojsonZipFileNamePlaceholder"),
        },
        exportProjectGeneration,
      );
      if (chosen === null) return false;
      defaultName = ensureZipFileName(chosen, slug);
    }
    if (useAppStore.getState().projectGeneration !== exportProjectGeneration) return false;
    const archive = await buildGeojsonZipArchive(collected.items);
    if (useAppStore.getState().projectGeneration !== exportProjectGeneration) return false;
    const savedPath = await saveBinaryFileWithFallback(archive, {
      defaultName,
      filters: [{ name: t("toolbar.item.geojsonZipFile"), extensions: ["zip"] }],
      browserTypes: [
        {
          description: t("toolbar.item.geojsonZipFile"),
          accept: { "application/zip": [".zip"] },
        },
      ],
      mimeType: "application/zip",
    });
    if (savedPath === null) return false;
    notify.success(t("toolbar.item.geojsonZipExported", { count: collected.items.length }), {
      dedupeKey: "export-geojson-zip",
    });
    if (collected.blockedDraftLayers.length > 0) {
      notify.warning(
        t("toolbar.item.geojsonZipBlockedDrafts", {
          count: collected.blockedDraftLayers.length,
          names: collected.blockedDraftLayers.join(", "),
        }),
        { dedupeKey: "export-geojson-zip-blocked" },
      );
    }
    if (collected.skippedLayers.length > 0) {
      notify.warning(
        t("toolbar.item.geojsonZipSkipped", {
          count: collected.skippedLayers.length,
          names: collected.skippedLayers.join(", "),
        }),
        { dedupeKey: "export-geojson-zip-skipped" },
      );
    }
    return true;
  };

  // Export all (or selected) GeoJSON vector layers in one `.zip` archive.
  const handleExportGeojsonZip = async (layerIds?: ReadonlySet<string>): Promise<boolean> => {
    if (!isExportDataAllowed() || isSavingRef.current) return false;
    isSavingRef.current = true;
    try {
      return await runExportGeojsonZip({ layerIds });
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotExportGeojsonZip"),
      );
      return false;
    } finally {
      isSavingRef.current = false;
    }
  };

  // Triggered from inside the Save Project embed prompt on web hosts, where
  // `isSavingRef` is already held by `saveProject`. Uses its own in-flight
  // guard so repeated clicks cannot launch overlapping exports.
  const handleExportEditedCopiesZip = async (layerIds: string[]): Promise<boolean> => {
    if (!isExportDataAllowed() || isExportingEditedCopiesZipRef.current) return false;
    isExportingEditedCopiesZipRef.current = true;
    setExportingEditedCopiesZip(true);
    try {
      return await runExportGeojsonZip({
        layerIds: new Set(layerIds),
        skipNamePrompt: true,
      });
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotExportGeojsonZip"),
      );
      return false;
    } finally {
      isExportingEditedCopiesZipRef.current = false;
      setExportingEditedCopiesZip(false);
    }
  };

  // Batch write-back handler for SaveLayerEditsDialog (issue #3528).
  const handleSaveSelectedLayerEdits = async (
    layerIds: string[],
    callbacks: {
      onLayerStart: (layerId: string) => void;
      onLayerDone: (result: BatchLayerSaveItemResult) => void;
    },
  ): Promise<{ hasIssues: boolean; aborted: boolean }> => {
    if (isBatchSavingLayersRef.current) return { hasIssues: false, aborted: true };
    isBatchSavingLayersRef.current = true;
    try {
      const startGeneration = useAppStore.getState().projectGeneration;
      const summary = await runSerializedLayerWrite(async () => {
        if (useAppStore.getState().projectGeneration !== startGeneration) {
          return { succeeded: 0, failed: 0, warnings: 0, aborted: true, results: [] };
        }
        const idSet = new Set(layerIds);
        const targets = useAppStore.getState().layers.filter((layer) => idSet.has(layer.id));
        return saveLayerEditsBatch(targets, {
          map: mapControllerRef.current?.getMap() ?? undefined,
          t,
          projectGeneration: startGeneration,
          onLayerStart: callbacks.onLayerStart,
          onLayerDone: callbacks.onLayerDone,
        });
      });
      const hasIssues = summary.failed > 0 || summary.warnings > 0;
      if (!summary.aborted && !hasIssues && summary.succeeded > 0) {
        notify.success(t("toolbar.item.saveLayerEditsSuccess", { count: summary.succeeded }), {
          dedupeKey: "save-layer-edits",
        });
      }
      return { hasIssues, aborted: summary.aborted };
    } finally {
      isBatchSavingLayersRef.current = false;
    }
  };

  // Desktop-only: save external GeoJSON copies of selected layers into a chosen folder.
  const handleSaveLayerCopiesToFolder = async (
    layerIds?: ReadonlySet<string>,
  ): Promise<boolean> => {
    if (!isExportDataAllowed() || isBatchSavingLayersRef.current) return false;
    isBatchSavingLayersRef.current = true;
    const startGeneration = useAppStore.getState().projectGeneration;
    try {
      const directory = await pickLocalDirectory();
      if (!directory || useAppStore.getState().projectGeneration !== startGeneration) return false;
      const result = await saveGeojsonCopiesToDirectory(useAppStore.getState().layers, directory, {
        map: mapControllerRef.current?.getMap() ?? undefined,
        layerIds,
        projectGeneration: startGeneration,
        fallbackErrorMessage: t("toolbar.error.couldNotSaveLayerCopies"),
      });
      if (result.aborted || useAppStore.getState().projectGeneration !== startGeneration) {
        return false;
      }
      if (result.written.length > 0) {
        notify.success(t("toolbar.item.saveCopiesWritten", { count: result.written.length }), {
          dedupeKey: "save-layer-copies",
        });
      }
      if (result.blockedDraftLayers.length > 0) {
        notify.warning(
          t("toolbar.item.geojsonZipBlockedDrafts", {
            count: result.blockedDraftLayers.length,
            names: result.blockedDraftLayers.join(", "),
          }),
          { dedupeKey: "save-layer-copies-blocked" },
        );
      }
      if (result.skippedLayers.length > 0) {
        notify.warning(
          t("toolbar.item.geojsonZipSkipped", {
            count: result.skippedLayers.length,
            names: result.skippedLayers.join(", "),
          }),
          { dedupeKey: "save-layer-copies-skipped" },
        );
      }
      if (result.errors.length > 0) {
        const details = result.errors
          .map((err) => (err.message ? `${err.layerName}: ${err.message}` : err.layerName))
          .join("; ");
        setActionError(details || t("toolbar.error.couldNotSaveLayerCopies"));
        return false;
      }
      return result.written.length > 0;
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotSaveLayerCopies"),
      );
      return false;
    } finally {
      isBatchSavingLayersRef.current = false;
    }
  };

  // Restyle the current project's layers from a layer styles file, matching
  // each entry to a layer by name, then report what matched.
  const handleImportLayerStyles = async () => {
    const importProjectGeneration = useAppStore.getState().projectGeneration;
    try {
      const picked = await pickLayerStylesFile();
      if (!picked) return;
      // The styles were picked for the project open when the import started.
      if (useAppStore.getState().projectGeneration !== importProjectGeneration) return;
      const applied = useAppStore.getState().applyLayerStyleEntries(picked.entries);
      const appliedIds = new Set(applied.map((match) => match.layerId));
      const usedEntries = new Set(applied.map((match) => match.entryIndex));
      const layers = useAppStore.getState().layers;
      const restyled = layers.filter((layer) => appliedIds.has(layer.id));
      // Report the entries no layer took, including a same-named entry of the
      // other style family and a duplicate shadowed by an earlier one.
      const unused = [
        ...new Set(
          picked.entries
            .filter((_, index) => !usedEntries.has(index))
            .map((entry) => entry.layerName),
        ),
      ];
      setLayerStyleImportResult({
        fileName: picked.name,
        restyled: restyled.map((layer) => layer.name),
        unused,
      });
    } catch (error) {
      if (useAppStore.getState().projectGeneration !== importProjectGeneration) return;
      console.error("Failed to import layer styles", error);
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotImportLayerStyles"),
      );
    }
  };

  /**
   * Export a portable snapshot folder: the project, copies of its local data
   * files (with their sidecars) and a manifest with SHA-256 checksums, written
   * under the folder the user picks. Desktop only: the browser cannot write a
   * folder. Nothing is overwritten; an existing folder of that name is
   * refused, and a failed export leaves no folder behind.
   */
  const handleExportPortableSnapshot = async (): Promise<boolean> => {
    if (!isTauri()) return false;
    const exportProjectGeneration = useAppStore.getState().projectGeneration;
    const parentDir = await pickLocalDirectory();
    if (!parentDir) return false;
    if (useAppStore.getState().projectGeneration !== exportProjectGeneration) return false;
    const built = await buildProjectForSnapshot();
    if (!built || useAppStore.getState().projectGeneration !== exportProjectGeneration) {
      return false;
    }
    const { project, defaultProjectName, redactedCredentials } = built;
    const destinationDir = joinLocalPath(parentDir, portableSnapshotFolderName(defaultProjectName));
    try {
      const result = await exportPortableSnapshot(desktopPortableSnapshotIo, project, {
        destinationDir,
        sourceProjectPath: useAppStore.getState().projectPath,
        generator: { name: "GeoLibre", version: APP_VERSION },
      });
      notify.success(
        t("notifications.portableSnapshotExported", { count: result.manifest.files.length }),
        { description: result.destinationDir, dedupeKey: "portable-snapshot" },
      );
      const { skipped } = result.manifest;
      if (skipped.length > 0) {
        notify.warning(
          t("notifications.portableSnapshotSourcesSkipped", {
            count: skipped.length,
            names: skipped.map((entry) => entry.sourcePath).join(", "),
          }),
          { dedupeKey: "portable-snapshot-skipped" },
        );
      }
      if (redactedCredentials > 0) {
        notify.warning(
          t("notifications.portableSnapshotCredentialsRemoved", { count: redactedCredentials }),
          { dedupeKey: "portable-snapshot-credentials" },
        );
      }
      return true;
    } catch (error) {
      console.error("Portable snapshot export failed", error);
      const snapshotError = error instanceof PortableSnapshotError ? error : null;
      const detail = snapshotError?.detail ?? {};
      if (snapshotError?.code === "destination-exists") {
        setActionError(
          typeof detail.stagingDir === "string"
            ? t("notifications.portableSnapshotStagingExists", { name: detail.stagingDir })
            : t("notifications.portableSnapshotExists", { name: destinationDir }),
        );
      } else if (snapshotError?.code === "too-large") {
        setActionError(t("notifications.portableSnapshotTooLarge"));
      } else if (snapshotError?.code === "source-missing") {
        setActionError(
          t("notifications.portableSnapshotSourceMissing", { name: String(detail.sourcePath) }),
        );
      } else {
        const reason =
          typeof detail.reason === "string"
            ? detail.reason
            : error instanceof Error
              ? error.message
              : String(error);
        setActionError(
          typeof detail.leftover === "string"
            ? t("notifications.portableSnapshotFailedLeftover", { reason, name: detail.leftover })
            : t("notifications.portableSnapshotFailed", { reason }),
        );
      }
      return false;
    }
  };

  return {
    handleExportHtml,
    handleExportPortableSnapshot,
    handleExportLightweightHtml,
    handleExportLayerStyles,
    handleExportLayers,
    handleExportGeojsonZip,
    handleExportEditedCopiesZip,
    exportingEditedCopiesZip,
    saveLayerEditsDialogOpen,
    setSaveLayerEditsDialogOpen,
    handleSaveSelectedLayerEdits,
    handleSaveLayerCopiesToFolder,
    handleImportLayerStyles,
    layerStyleImportResult,
    setLayerStyleImportResult,
  };
}

import {
  DEFAULT_PROJECT_NAME,
  detachProjectCopy,
  estimateGeoArrowSerializedGeoJsonBytes,
  hasLayerVectorData,
  isFetchedGeoJson,
  materializeLayerGeoJson,
  parseProject,
  projectFromStore,
  redactProjectCredentials,
  resolveLayerGeoArrow,
  excludeHiddenFieldsFromProject,
  extractLayerStyleEntries,
  serializeLayerStylesFile,
  serializeLayersFile,
  serializeProject,
  splitProjectCredentials,
  useAppStore,
  withoutHistory,
  type GeoLibreLayer,
  type GeoLibreProject,
} from "@geolibre/core";
import { addArcGISLayer } from "@geolibre/plugins/arcgis-layer";
import { addRasterToMap } from "@geolibre/plugins/maplibre-raster";
import { fetchPortalUser } from "@geolibre/plugins/arcgis-portal-api";
import { getGeometryEditTargetLayerId } from "@geolibre/plugins/geo-editor-state";
import { isRecoverableNonTiledRasterError } from "@geolibre/plugins/non-tiled-raster-error";
import { materializeEmbeddableVectorLayers } from "@geolibre/plugins/maplibre-vector";
import { type ArcGISLayerOptions } from "@geolibre/plugins";
import type { FeatureCollection } from "geojson";
import { type FormEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { confirmDiscardAttributeDrafts } from "../lib/attribute-draft-guard";
import {
  discardEditedWfsGeometry,
  embedEditedGeometry,
  hasEditedGeometry,
} from "../lib/edited-geometry-save";
import { useTranslation } from "react-i18next";
import { createAppAPI, getPluginManager } from "./usePlugins";
import { pluginManifestUrlsForIds } from "../lib/external-plugins";
import {
  browserSaveFallsBackToDownload,
  isAbsoluteLocalPath,
  isHttpUrl,
  isTauri,
  loadDroppedRasterPaths,
  openArcgisProjectFile,
  openProjectFile,
  openQgisProjectFile,
  openRecentProjectFile,
  pickLocalDirectory,
  RecentProjectGoneError,
  saveBinaryFileWithFallback,
  saveProjectFile,
  saveProjectFileToPath,
  saveStartupProjectSnapshot,
  saveTextFileWithFallback,
  type OpenedProjectFile,
} from "../lib/tauri-io";
import { useDesktopSettingsStore } from "./useDesktopSettings";
import { buildProjectHtml, viewerChromeParams } from "../lib/html-export";
import { isLayersPanelCollapsed } from "../lib/layer-panel-collapse";
import {
  ensureHtmlFileName,
  ensureJsonFileName,
  ensureProjectFileName,
  ensureZipFileName,
  suggestedProjectName,
} from "../lib/file-names";
import {
  applyExternalCopyReferences,
  listWritableLayerCandidates,
  saveGeojsonCopiesToDirectory,
  saveLayerEditsBatch,
  type BatchLayerSaveItemResult,
} from "../lib/batch-layer-save";
import { fileBaseName } from "../lib/file-io/paths";
import {
  buildGeojsonZipArchive,
  buildProjectGeojsonZipSlug,
  collectGeojsonLayersForExport,
  isExportDataAllowed,
  isExportableGeojsonLayer,
} from "../lib/geojson-zip-export";
import { pickLayerStylesFile } from "../lib/layer-style-files";
import { dismissNotification, notify } from "../lib/notify";
import { notifyUnsavedLocalRasters } from "../lib/local-raster-notices";
import { APP_LAYERS_FILE_HOST, buildLayersFileContent } from "../lib/startup-layers";
import { mergeStringLists } from "../lib/string-lists";
import { fetchProjectFromUrl } from "../lib/project-url";
import { getShareFetch } from "../lib/share-fetch";
import {
  resolveShareBaseUrl,
  sharedProjectContentMatches,
  shareHostLabel,
  ShareUploadError,
  updateSharedProjectContent,
  uploadProjectToShare,
} from "../lib/share-geolibre";
import { resolveProjectStorage } from "../lib/project-storage";
import {
  resolveShareRequestToken,
  ShareOAuthError,
  shareOAuthErrorKey,
  supportsShareOAuth,
  useShareOAuthStore,
} from "../lib/share-oauth";
import { shareAuthorizedFetch } from "../lib/share-gallery";
import { normalizeProjectUrl } from "../lib/urls";
import { recordExplicitProjectSave } from "../lib/project-history-session";
import {
  canSaveVectorFileReferences,
  durableVectorDataChoice,
  rememberProjectSaveChoices,
  reusableCredentialChoice,
  reusableVectorDataChoice,
  saveChoicesForProject,
  type ProjectSaveChoices,
} from "../lib/project-save-choices";
import { startupSettingsAfterForcedSaveAs } from "../lib/startup-project";
import { resolveProjectXyzLayers, routeWmsLayerThroughNativeProtocol } from "../lib/xyz-url";
import {
  importQgisProject,
  materializeQgisFormRelations,
  materializeQgisRemoteLayers,
  type QgisFormImportNote,
  type QgisProjectImportWarning,
  type QgisStyleImportNote,
} from "../lib/qgis-project-import";
import { readQgisSnapshotTable } from "../lib/qgis-form-tables";
import { qgisRemoteFetch, readQgisRemoteVector } from "../lib/qgis-remote-vector";
import {
  startProjectImportSession,
  type ProjectImportSession,
} from "../lib/project-import-session";
import {
  dropArcgisImportLayers,
  pruneArcgisImportGroups,
  readArcgisProject,
  type ArcgisFeatureServiceImport,
  type ArcgisProjectMapChoice,
} from "../lib/arcgis-project-import";
import { arcgisLayerTokenProvider, useArcGISAuthStore } from "../lib/arcgis-oauth";
import {
  cachedOrgIdLookup,
  serviceTokenProvider,
  signInForImportedService,
} from "../lib/arcgis-project-services";
import { loadArcgisFileGeodatabaseLayers } from "../lib/arcgis-gdb-import";
import { listFileGeodatabaseLayers, readFileGeodatabaseLayer } from "../lib/file-gdb";
import { startGeoLibreSidecar } from "../lib/sidecar";
import { loadArcgisFolderLayers } from "../lib/arcgis-workspace-repair";
import { readLocalVectorFeatures } from "../lib/restore-local-layers";
import { useArcgisImportReport } from "./useArcgisImportReport";
import type { MapControllerRef } from "../components/layout/toolbar/constants";
import { IS_MAS_BUILD } from "../lib/build-flags";
import { resolveDroppedProjectIfCurrent } from "../lib/dropped-project";
import { useWindowCloseGuard } from "./useWindowCloseGuard";
import {
  featureCollectionByteLength,
  isSerializationTooLargeError,
} from "../lib/project-serialization-limits";
import {
  projectCredentialRollback,
  projectCredentialsInKeychain,
  rememberProjectCredentials,
} from "../lib/project-credentials";

/** Keychain changes a save made early, undone unless the project is written. */
interface SaveCredentials {
  rollback: Record<string, string> | null;
  written: boolean;
  /** Every credential reached the keychain and was left out of the file. */
  stripped: boolean;
  /** The user chose to keep the remaining credentials in the file. */
  keptPlaintext: boolean;
}

/** A pending "strip credentials before saving?" prompt. */
export interface CredentialStripPrompt {
  count: number;
  /** Project generation that opened the prompt. */
  projectGeneration: number;
  resolve: (choice: "strip" | "keep" | "cancel") => void;
}

export interface DroppedProjectPrompt {
  project: GeoLibreProject;
  path: string | null;
  text: string;
  /** Project generation that opened the prompt. */
  projectGeneration: number;
  /** Serialized workspace state covered by the open/discard decision. */
  projectFingerprint: string | null;
  /** Monotonic token ensuring the newest accepted drop wins. */
  operationId: number;
}

/**
 * Embedded-data size above which the save prompt warns that the project will be
 * slow (or impossible) to reopen and points at PMTiles/FlatGeobuf instead.
 *
 * Embedded GeoJSON is parsed and held in memory in full when the project is
 * reopened, so a browser tab can run out of memory and drop the layers with no
 * error (GeoLibre#1829). 50 MB is well under that cliff while leaving ordinary
 * projects unbothered.
 */
export const LARGE_EMBED_WARNING_BYTES = 50 * 1024 * 1024;

export type EmbedVectorDataPromptChoice =
  | "embed"
  | "noembed"
  | "overwrite-sources"
  | "save-copies"
  | "cancel";

/**
 * A pending "embed local vector data?" prompt, shown on the web when saving a
 * project that has local-file Add Vector Layer layers whose data would
 * otherwise be lost on reopen (the browser exposes no path to re-read them).
 */
export interface EmbedVectorDataPrompt {
  /** Whether saving references would lose committed geometry edits. */
  hasGeometryEdits: boolean;
  /** Number of local-file vector layers that can be embedded. */
  count: number;
  /** Number of edited layers whose source files can be overwritten directly. */
  writableEditedCount: number;
  /** Number of edited layers that can be exported as external GeoJSON copies. */
  exportableEditedCount: number;
  /** Ids of edited exportable layers (for web "Export copies (ZIP)" without dismissing). */
  editedExportableLayerIds: string[];
  /** Total embedded size in bytes, for the size warning. */
  bytes: number;
  /**
   * Non-sandboxed desktop hosts can save layers as file references (reloaded
   * from disk on reopen) instead of embedding. Mac App Store builds are desktop
   * hosts too, but must embed because their file access expires after relaunch.
   */
  desktop: boolean;
  /** Whether the host can persist a path-only project that survives relaunch. */
  allowFileReferences: boolean;
  /** Whether the deployment and session role permit exporting layer data. */
  allowExportData: boolean;
  /** Project generation that opened the prompt. */
  projectGeneration: number;
  resolve: (choice: EmbedVectorDataPromptChoice) => void;
}

/**
 * A pending "name this file" prompt, shown when a save runs in a browser that
 * can only download under a fixed name. Used by Save As (or a first Save) and by
 * Export as Interactive HTML; the dialog copy is carried on the prompt so the
 * same component serves both.
 */
export interface SaveNamePrompt {
  /** Project generation that opened the prompt. */
  projectGeneration: number;
  resolve: (name: string | null) => void;
  /** Dialog title. */
  title: string;
  /** Dialog description, explaining the browser-download behaviour. */
  description: string;
  /** Label for the file-name input. */
  label: string;
  /** Placeholder for the file-name input. */
  placeholder: string;
}

/**
 * A pending "which map?" prompt, shown when an ArcGIS Pro project holds more
 * than one 2D map. Resolves with the chosen map's index, or null if cancelled.
 */
export interface ArcgisMapPrompt {
  /** Project generation that opened the prompt. */
  projectGeneration: number;
  /** The project file's name, for the dialog description. */
  fileName: string;
  maps: ArcgisProjectMapChoice[];
  resolve: (index: number | null) => void;
}

export interface RemoteSignInPrompt {
  projectGeneration: number;
  shareHost: string;
  oauthSupported: boolean;
  resolve: (signedIn: boolean) => void;
}

export interface RemoteSharedProjectTarget {
  id: string;
  versionCount: number;
  canEdit: boolean;
  token: string;
  baseUrl: string;
  oauthSessionRevision?: number;
}

/**
 * Detects a plain GeoJSON layer that a desktop drag-drop or Add Data import
 * embedded from a local file whose absolute path was captured, so its data can
 * be re-read from disk on reopen rather than embedded in the project. Excludes
 * Add Vector Layer control layers (restored by their own path) and other
 * external-native/plugin layers, and any layer whose `sourcePath` is a URL.
 *
 * @param layer - A store layer.
 * @returns True when the layer's features should be saved as a path, not embedded.
 */
function isReloadableLocalFileLayer(layer: GeoLibreLayer): boolean {
  return (
    layer.type === "geojson" &&
    hasLayerVectorData(layer) &&
    typeof layer.sourcePath === "string" &&
    isAbsoluteLocalPath(layer.sourcePath) &&
    layer.metadata.externalNativeLayer !== true &&
    layer.metadata.sourceKind == null
  );
}

/**
 * Let React commit a newly loaded project before a plugin attaches native map
 * sources. A project load can replace the MapLibre style (and always schedules
 * a layer sync); adding a raster in the same tick can therefore attach it to
 * the outgoing style. Its store entry survives, but the native raster source
 * is removed by the pending style/layer update.
 */
function importedProjectMapReady(
  mapControllerRef: MapControllerRef,
  basemapWillChange: boolean,
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<void> {
  const map = mapControllerRef.current?.getMap();
  const styleReady =
    map && basemapWillChange
      ? new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            map.off("style.load", finish);
            map.off("error", onError);
            signal?.removeEventListener("abort", finish);
            resolve();
          };
          const onError = (event: unknown) => {
            // Ignore per-tile or per-source errors so an unrelated failing
            // layer does not resolve the wait before the new basemap style loads.
            if (event && typeof event === "object" && ("tile" in event || "sourceId" in event)) {
              return;
            }
            finish();
          };
          const timer = window.setTimeout(finish, timeoutMs);
          map.on("style.load", finish);
          map.on("error", onError);
          signal?.addEventListener("abort", finish, { once: true });
        })
      : Promise.resolve();

  return (async () => {
    // Let the project store update commit and its MapCanvas effects run first.
    // Register the style listener above (before loadProject) so a fast inline
    // style cannot finish between the store update and this wait.
    if (signal?.aborted) return;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (signal?.aborted) return;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (signal?.aborted) return;
    await styleReady;
  })();
}

/**
 * Adds one raster from an imported QGIS/ArcGIS Pro project and places it in its
 * imported group.
 *
 * The raster's id is chosen here, so every follow-up touches only the layer
 * this call added, never one the user or a concurrent add created.
 * `addRasterToMap` removes its own raster when the load fails, except for the
 * striped "not tiled" rejection: that raster stays on the map while the
 * registered non-tiled handler offers to convert it to a COG, so it still goes
 * into its group and is neither rolled back nor reported (GeoLibre#1637).
 *
 * Once `session` is superseded the raster is not added at all, and nothing is
 * touched afterwards: a raster that got in first left with the project that
 * was replaced, and the replacement must stay exactly as it was opened.
 *
 * @param app - The app API for the live map.
 * @param source - Raster source resolved from the project's layer path.
 * @param options - Passed through to {@link addRasterToMap}.
 * @param groupId - Imported layer group to move the raster into, if any.
 * @param session - The import this raster belongs to.
 * @returns The raster's store id, or undefined once the import is superseded.
 * @throws The load error, unless the import was superseded or the raster is
 *   only not tiled.
 */
async function addImportedProjectRaster(
  app: ReturnType<typeof createAppAPI>,
  source: Parameters<typeof addRasterToMap>[1],
  options: Parameters<typeof addRasterToMap>[2],
  groupId: string | undefined,
  session: ProjectImportSession,
): Promise<string | undefined> {
  const id = `raster-${crypto.randomUUID().slice(0, 8)}`;
  try {
    await addRasterToMap(app, source, { ...options, id, signal: session.signal });
  } catch (error) {
    if (session.superseded()) return undefined;
    if (!isRecoverableNonTiledRasterError(error)) {
      // Normally already gone; make sure a partial layer never outlives the
      // warning that reports it as not loaded.
      if (useAppStore.getState().layers.some((layer) => layer.id === id)) {
        useAppStore.getState().removeLayer(id);
      }
      throw error;
    }
  }
  if (session.superseded()) return undefined;
  const { layers, moveLayerToGroup } = useAppStore.getState();
  if (groupId && layers.some((layer) => layer.id === id)) moveLayerToGroup(id, groupId);
  return id;
}

/**
 * How the ArcGIS plugin's feature loader should open one FeatureServer sublayer
 * from an imported ArcGIS Pro project.
 *
 * The layer uses an existing ArcGIS sign-in only where
 * {@link signInForImportedService} allows it, and loads anonymously otherwise.
 * Renewed tokens for its later requests (viewport queries, refresh, edits) pass
 * the same rule through {@link serviceTokenProvider}: if the portal's session
 * switches to an account in another organisation, that account's token is
 * withheld from an ArcGIS Online hosted service. Both stay in memory and are
 * never saved with the project.
 */
async function importedFeatureServiceOptions(
  service: ArcgisFeatureServiceImport,
  translate: Parameters<typeof arcgisLayerTokenProvider>[1],
  orgId: (portal: string, token: string) => Promise<string | undefined>,
): Promise<ArcGISLayerOptions> {
  const signIn = await signInForImportedService(service.url, {
    portals: Object.keys(useArcGISAuthStore.getState().connections),
    token: (portal) => arcgisLayerTokenProvider(portal, translate)(),
    orgId,
  });
  return {
    layerType: "feature",
    sourceType: "url",
    url: service.url,
    ...(signIn
      ? {
          token: signIn.token,
          tokenProvider: serviceTokenProvider(
            service.url,
            signIn.portal,
            arcgisLayerTokenProvider(signIn.portal, translate),
            orgId,
          ),
        }
      : {}),
  };
}

/** What Import Layer Styles did, shown in its summary dialog. */
export interface LayerStyleImportResult {
  /** The imported file's name. */
  fileName: string;
  /** Names of the layers that were restyled. */
  restyled: string[];
  /** Layer names in the file that no layer in the project took. */
  unused: string[];
}

/**
 * Bundles every project file action (open from file/URL/recent, save, save as)
 * along with the related dialog state (Open-from-URL, env-var strip prompt, and
 * the shared action-error dialog).
 *
 * @param mapControllerRef - Ref to the live MapController, read when serializing.
 * @returns Handlers and state consumed by the toolbar menus and dialogs.
 */
export function useProjectFileActions(mapControllerRef: MapControllerRef) {
  const { t } = useTranslation();
  const loadProject = useAppStore((s) => s.loadProject);
  const setProjectPath = useAppStore((s) => s.setProjectPath);
  const rememberRecentProject = useAppStore((s) => s.rememberRecentProject);
  const forgetRecentProject = useAppStore((s) => s.forgetRecentProject);
  const markSaved = useAppStore((s) => s.markSaved);
  const projectGeneration = useAppStore((s) => s.projectGeneration);

  const [actionError, setActionError] = useState<string | null>(null);
  const [droppedProjectPrompt, setDroppedProjectPrompt] = useState<DroppedProjectPrompt | null>(
    null,
  );
  const [droppedProjectSaving, setDroppedProjectSaving] = useState(false);
  const droppedProjectPromptRef = useRef<DroppedProjectPrompt | null>(null);
  const droppedProjectOperationRef = useRef(0);
  const [qgisImportWarnings, setQgisImportWarnings] = useState<QgisProjectImportWarning[] | null>(
    null,
  );
  const [qgisImportFormNotes, setQgisImportFormNotes] = useState<QgisFormImportNote[] | null>(null);
  const [qgisImportStyleNotes, setQgisImportStyleNotes] = useState<QgisStyleImportNote[] | null>(
    null,
  );
  const arcgisImportReport = useArcgisImportReport(setActionError);
  const [arcgisMapPrompt, setArcgisMapPrompt] = useState<ArcgisMapPrompt | null>(null);
  const [layerStyleImportResult, setLayerStyleImportResult] =
    useState<LayerStyleImportResult | null>(null);
  const [projectUrlDialogOpen, setProjectUrlDialogOpen] = useState(false);
  const [projectUrl, setProjectUrl] = useState("");
  const [projectUrlError, setProjectUrlError] = useState<string | null>(null);
  const [projectUrlLoading, setProjectUrlLoading] = useState(false);
  const [saveLayerEditsDialogOpen, setSaveLayerEditsDialogOpen] = useState(false);
  const [exportingEditedCopiesZip, setExportingEditedCopiesZip] = useState(false);
  const isExportingEditedCopiesZipRef = useRef(false);
  const [credentialStripPrompt, setCredentialStripPrompt] = useState<CredentialStripPrompt | null>(
    null,
  );
  const [embedVectorDataPrompt, setEmbedVectorDataPrompt] = useState<EmbedVectorDataPrompt | null>(
    null,
  );
  const [saveNamePrompt, setSaveNamePrompt] = useState<SaveNamePrompt | null>(null);
  const [saveNameInput, setSaveNameInput] = useState("");
  const [remoteSignInPrompt, setRemoteSignInPrompt] = useState<RemoteSignInPrompt | null>(null);
  const [remoteSaveWarning, setRemoteSaveWarning] = useState<RemoteSharedProjectTarget | null>(
    null,
  );
  const projectUrlAbortRef = useRef<AbortController | null>(null);
  const recentAbortRef = useRef<AbortController | null>(null);
  const fileOpenAbortRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      fileOpenAbortRef.current?.abort();
      fileOpenAbortRef.current = null;
    },
    [],
  );
  // Separate from projectUrlAbortRef so a gallery open and an Open-from-URL
  // submit can't abort each other's in-flight fetch.
  const shareUrlAbortRef = useRef<AbortController | null>(null);
  // Retain explicit, non-cancel save decisions for this project only. The
  // generation check clears them synchronously when newProject/loadProject
  // switches the store, including before React has rendered the new project.
  const saveChoicesRef = useRef<ProjectSaveChoices | null>(null);
  // Guards against overlapping saves: a second save started while a prompt
  // dialog is open would overwrite the pending prompt and strand the first
  // call's unresolved promise.
  const isSavingRef = useRef(false);
  // Dedicated guard for batch layer write-back / copy-to-folder UI triggers so
  // a folder picker never blocks Save Project, while `layerWriteChainRef`
  // serializes actual local source write-backs across Save Project and batch save.
  const isBatchSavingLayersRef = useRef(false);
  const layerWriteChainRef = useRef<Promise<void>>(Promise.resolve());
  const runSerializedLayerWrite = <T>(task: () => Promise<T>): Promise<T> => {
    const next = layerWriteChainRef.current.then(task, task);
    layerWriteChainRef.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  const remoteProjectRef = useRef<
    (RemoteSharedProjectTarget & { projectGeneration: number }) | null
  >(null);
  // Do not keep a remote edit target after its OAuth project session changes.
  // The loaded map remains available for a local Save As.
  useLayoutEffect(
    () =>
      useShareOAuthStore.subscribe((state) => {
        const target = remoteProjectRef.current;
        if (
          target?.oauthSessionRevision !== undefined &&
          target.oauthSessionRevision !== state.sessionRevision
        ) {
          remoteProjectRef.current = null;
          setRemoteSaveWarning(null);
        }
      }),
    [],
  );

  // Settling a prompt means resolving its promise and clearing the dialog
  // state. Each pattern lives here once so the dialog handlers further down and
  // the generation-change cancellation below cannot drift apart. They close over
  // nothing but their setters, so their identity is stable and the effect below
  // still re-runs only when a prompt or the generation changes.
  const settleCredentialStripPrompt = useCallback(
    (prompt: CredentialStripPrompt | null, choice: "strip" | "keep" | "cancel") => {
      // Resolve outside the state updater (updaters must be side-effect free).
      prompt?.resolve(choice);
      setCredentialStripPrompt(null);
    },
    [],
  );
  const settleEmbedVectorDataPrompt = useCallback(
    (prompt: EmbedVectorDataPrompt | null, choice: EmbedVectorDataPromptChoice) => {
      prompt?.resolve(choice);
      setEmbedVectorDataPrompt(null);
    },
    [],
  );
  const settleSaveNamePrompt = useCallback((prompt: SaveNamePrompt | null, name: string | null) => {
    prompt?.resolve(name);
    setSaveNamePrompt(null);
    setSaveNameInput("");
  }, []);
  const settleArcgisMapPrompt = useCallback(
    (prompt: ArcgisMapPrompt | null, index: number | null) => {
      prompt?.resolve(index);
      setArcgisMapPrompt(null);
    },
    [],
  );
  const settleRemoteSignInPrompt = useCallback(
    (prompt: RemoteSignInPrompt | null, signedIn: boolean) => {
      prompt?.resolve(signedIn);
      setRemoteSignInPrompt((current) => (current === prompt ? null : current));
    },
    [],
  );

  // A project can be replaced by an external open action while a modal save
  // prompt is visible. Cancel the stale promise immediately so its dialog does
  // not cover the replacement project and its save guard is released.
  // useLayoutEffect (not useEffect) so the stale dialog is gone in the same
  // commit that swapped the project, rather than lingering for one paint.
  useLayoutEffect(() => {
    if (
      remoteProjectRef.current &&
      remoteProjectRef.current.projectGeneration !== projectGeneration
    ) {
      remoteProjectRef.current = null;
      setRemoteSaveWarning(null);
    }
    if (credentialStripPrompt && credentialStripPrompt.projectGeneration !== projectGeneration) {
      settleCredentialStripPrompt(credentialStripPrompt, "cancel");
    }
    if (embedVectorDataPrompt && embedVectorDataPrompt.projectGeneration !== projectGeneration) {
      settleEmbedVectorDataPrompt(embedVectorDataPrompt, "cancel");
    }
    if (saveNamePrompt && saveNamePrompt.projectGeneration !== projectGeneration) {
      settleSaveNamePrompt(saveNamePrompt, null);
    }
    if (remoteSignInPrompt && remoteSignInPrompt.projectGeneration !== projectGeneration) {
      settleRemoteSignInPrompt(remoteSignInPrompt, false);
    }
    // Another project opened while the map picker waited: importing over it
    // would replace the project the user just opened.
    if (arcgisMapPrompt && arcgisMapPrompt.projectGeneration !== projectGeneration) {
      settleArcgisMapPrompt(arcgisMapPrompt, null);
    }
    if (droppedProjectPrompt && droppedProjectPrompt.projectGeneration !== projectGeneration) {
      droppedProjectPromptRef.current = null;
      setDroppedProjectPrompt(null);
      setDroppedProjectSaving(false);
    }
  }, [
    arcgisMapPrompt,
    credentialStripPrompt,
    droppedProjectPrompt,
    embedVectorDataPrompt,
    projectGeneration,
    remoteSignInPrompt,
    saveNamePrompt,
    settleArcgisMapPrompt,
    settleCredentialStripPrompt,
    settleEmbedVectorDataPrompt,
    settleRemoteSignInPrompt,
    settleSaveNamePrompt,
  ]);

  // Close the Save Layer Edits dialog only when the loaded project itself
  // switches, not when unrelated prompts (e.g. a dropped-project confirmation)
  // appear over the same workspace.
  useLayoutEffect(() => {
    setSaveLayerEditsDialogOpen(false);
  }, [projectGeneration]);

  // On Android a project lives behind a `content://` URI whose read grant dies
  // with the process, so the startup restore has nothing to reopen on the next
  // launch (GeoLibre#1948). Keep a copy in the app's own storage whenever the
  // startup preference points at the project being opened or saved. Fire and
  // forget: a failed copy is logged inside and must not fail the open or save.
  const rememberStartupProjectSnapshot = (path: string, text: string) => {
    void saveStartupProjectSnapshot(
      path,
      text,
      useDesktopSettingsStore.getState().desktopSettings.startup,
    );
  };

  const handleOpenFromFile = async () => {
    fileOpenAbortRef.current?.abort();
    const controller = new AbortController();
    fileOpenAbortRef.current = controller;
    const startGeneration = useAppStore.getState().projectGeneration;
    try {
      const result = await openProjectFile();
      if (
        !result ||
        controller.signal.aborted ||
        useAppStore.getState().projectGeneration !== startGeneration
      ) {
        return;
      }
      const project = await resolveProjectXyzLayers(result.project, controller.signal);
      if (
        controller.signal.aborted ||
        useAppStore.getState().projectGeneration !== startGeneration
      ) {
        return;
      }
      // Asked after the awaits, so drafts made meanwhile are covered too.
      if (!confirmDiscardAttributeDrafts()) return;
      loadProject(project, result.path, {
        rememberRecent: isTauri(),
      });
      rememberStartupProjectSnapshot(result.path, result.text);
    } catch (error) {
      if (controller.signal.aborted) return;
      console.error("Failed to open project", error);
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotOpenProject"),
      );
    } finally {
      if (fileOpenAbortRef.current === controller) {
        fileOpenAbortRef.current = null;
      }
    }
  };

  const loadDroppedProject = async (candidate: DroppedProjectPrompt) => {
    return resolveDroppedProjectIfCurrent({
      project: candidate.project,
      projectGeneration: candidate.projectGeneration,
      projectFingerprint: candidate.projectFingerprint,
      isCurrentOperation: () =>
        droppedProjectOperationRef.current === candidate.operationId &&
        useAppStore.getState().projectGeneration === candidate.projectGeneration,
      getWorkspaceState: () => ({
        projectGeneration: useAppStore.getState().projectGeneration,
        isDirty: useAppStore.getState().isDirty,
        projectFingerprint: useAppStore.getState().isDirty
          ? serializeProject(projectFromStore(useAppStore.getState()))
          : null,
      }),
      resolveProject: resolveProjectXyzLayers,
      loadProject: (project) => {
        // Asked only once the replacement is certain: after the save prompt
        // and the remote-layer awaits, so no later draft is dropped unasked.
        if (!confirmDiscardAttributeDrafts()) return false;
        loadProject(project, candidate.path, {
          rememberRecent: isTauri() && candidate.path !== null,
        });
        if (candidate.path) rememberStartupProjectSnapshot(candidate.path, candidate.text);
        return true;
      },
      workspaceChanged: (state, project) => {
        const updated = {
          ...candidate,
          project,
          projectGeneration: state.projectGeneration,
          projectFingerprint: state.projectFingerprint,
        };
        droppedProjectPromptRef.current = updated;
        setDroppedProjectPrompt(updated);
      },
    });
  };

  /** Parse and open a project supplied by either browser or native drag-and-drop. */
  const handleDroppedProject = async (text: string, path: string | null): Promise<boolean> => {
    try {
      const candidate = {
        project: parseProject(text),
        path,
        text,
        projectGeneration: useAppStore.getState().projectGeneration,
        projectFingerprint: useAppStore.getState().isDirty
          ? serializeProject(projectFromStore(useAppStore.getState()))
          : null,
        operationId: ++droppedProjectOperationRef.current,
      };
      if (useAppStore.getState().isDirty) {
        droppedProjectPromptRef.current = candidate;
        setDroppedProjectPrompt(candidate);
        return false;
      }
      return await loadDroppedProject(candidate);
    } catch (error) {
      console.error("Failed to open dropped project", error);
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotOpenProject"),
      );
      return false;
    }
  };

  /** Open a project path delivered by the operating system or another app instance. */
  const handleNativeProjectOpen = async (path: string): Promise<boolean> => {
    try {
      const result = await openRecentProjectFile(path);
      return await handleDroppedProject(result.text, result.path);
    } catch (error) {
      console.error("Failed to open native project path", error);
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotOpenProject"),
      );
      return false;
    }
  };

  const resolveDroppedProjectPrompt = async (choice: "save" | "discard" | "cancel") => {
    if (droppedProjectSaving) return;
    const candidate = droppedProjectPrompt;
    if (!candidate) return;
    if (choice === "cancel") {
      droppedProjectPromptRef.current = null;
      setDroppedProjectPrompt(null);
      return;
    }
    if (choice === "save") {
      setDroppedProjectSaving(true);
      setDroppedProjectPrompt(null);
      try {
        if (!(await saveProject())) {
          if (droppedProjectPromptRef.current === candidate) setDroppedProjectPrompt(candidate);
          return;
        }
      } finally {
        setDroppedProjectSaving(false);
      }
      if (droppedProjectPromptRef.current !== candidate) return;
    }
    droppedProjectPromptRef.current = null;
    setDroppedProjectPrompt(null);
    const decidedCandidate = {
      ...candidate,
      projectFingerprint: useAppStore.getState().isDirty
        ? serializeProject(projectFromStore(useAppStore.getState()))
        : null,
    };
    try {
      await loadDroppedProject(decidedCandidate);
    } catch (error) {
      console.error("Failed to open dropped project", error);
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotOpenProject"),
      );
    }
  };

  const handleImportQgisProject = async () => {
    // Started before the file is read: the reads below can outlast the user
    // opening something else, and loading the import then would replace the
    // project they just opened.
    const session = startProjectImportSession();
    try {
      const result = await openQgisProjectFile();
      if (!result || session.superseded()) return;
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
          await loadArcgisFileGeodatabaseLayers(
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
      let pending: Awaited<ReturnType<typeof loadArcgisFolderLayers>> | null = null;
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
      arcgisImportReport.show(
        imported.warnings,
        pending && {
          projectPath: result.path,
          order: imported.layerOrder,
          storeIds,
          pending,
          projectLoadCount: useAppStore.getState().projectLoadCount,
        },
      );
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

  const handleOpenFromUrl = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalizedUrl = normalizeProjectUrl(projectUrl);
    if (!normalizedUrl) {
      setProjectUrlError(t("toolbar.error.invalidProjectUrl"));
      return;
    }

    projectUrlAbortRef.current?.abort();
    const controller = new AbortController();
    projectUrlAbortRef.current = controller;

    setProjectUrlLoading(true);
    setProjectUrlError(null);

    try {
      const result = await openRecentProjectFile(normalizedUrl, controller.signal);
      const project = await resolveProjectXyzLayers(result.project, controller.signal);
      if (controller.signal.aborted || !confirmDiscardAttributeDrafts()) return;
      loadProject(project, result.path);
      setProjectUrl("");
      setProjectUrlDialogOpen(false);
    } catch (error) {
      if (controller.signal.aborted) return;
      console.error("Failed to open project URL", error);
      setProjectUrlError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotOpenProjectUrl"),
      );
    } finally {
      if (projectUrlAbortRef.current === controller) {
        projectUrlAbortRef.current = null;
        setProjectUrlLoading(false);
      }
    }
  };

  // Load a project directly from a known URL (e.g. a Project Gallery card's raw
  // JSON URL), bypassing the URL-input dialog. Mirrors handleOpenFromUrl's
  // fetch → resolve → loadProject flow but takes the URL as an argument and
  // rethrows on failure so the caller (the gallery dialog) can show the error
  // inline next to the card it came from.
  //
  // When `authToken` is set (the user has a share API token), the request to the
  // share host carries it as a Bearer token so the owner's unlisted and private
  // projects load too. The token is attached only for the share host (see
  // shareAuthorizedFetch), never to third-party hosts a project might reference —
  // so when no share host is configured, the plain fetch is used and the token is
  // simply not sent anywhere. Token-authenticated opens are not remembered as
  // recent (path = null), since reopening a private URL on restart would 403
  // without the header.
  const [saveTemplateDialogOpen, setSaveTemplateDialogOpen] = useState(false);

  const openProjectFromShareUrl = async (
    url: string,
    options: {
      authToken?: string;
      asCopy?: boolean;
      oauthSessionRevision?: number;
      remoteProject?: RemoteSharedProjectTarget;
      /**
       * Lets the caller cancel the open (e.g. the New Project dialog closing
       * mid-download): an abort before the project loads leaves the current
       * project untouched.
       */
      signal?: AbortSignal;
    } = {},
  ): Promise<boolean> => {
    const normalizedUrl = normalizeProjectUrl(url);
    if (!normalizedUrl) {
      throw new Error(t("toolbar.error.invalidProjectUrl"));
    }

    shareUrlAbortRef.current?.abort();
    const controller = new AbortController();
    shareUrlAbortRef.current = controller;
    const onAbort = () => controller.abort();
    if (options.signal?.aborted) controller.abort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      let project: Awaited<ReturnType<typeof resolveProjectXyzLayers>>;
      // One decision drives both the fetch and whether the URL is remembered: a
      // token is only actually sent when there is a share host to send it to, and
      // an unauthenticated open of a public URL should still be remembered.
      const shareBaseUrl = resolveShareBaseUrl();
      const shareAuth =
        options.authToken && shareBaseUrl
          ? { token: options.authToken, baseUrl: shareBaseUrl }
          : null;
      if (shareAuth) {
        const fetched = await fetchProjectFromUrl(normalizedUrl, {
          signal: controller.signal,
          fetchImpl: shareAuthorizedFetch(shareAuth.token, shareAuth.baseUrl, getShareFetch()),
        });
        project = await resolveProjectXyzLayers(fetched, controller.signal);
      } else {
        const result = await openRecentProjectFile(normalizedUrl, controller.signal);
        project = await resolveProjectXyzLayers(result.project, controller.signal);
      }

      if (controller.signal.aborted) return false;
      if (
        options.oauthSessionRevision !== undefined &&
        options.oauthSessionRevision !== useShareOAuthStore.getState().sessionRevision
      )
        return false;
      if (!confirmDiscardAttributeDrafts()) return false;

      if (options.asCopy) {
        const detached = detachProjectCopy(project, { nameSuffix: "" });
        loadProject(detached, null);
        remoteProjectRef.current = null;
        useAppStore.setState({ isDirty: true });
      } else {
        loadProject(project, shareAuth ? null : normalizedUrl);
        const generation = useAppStore.getState().projectGeneration;
        remoteProjectRef.current = options.remoteProject
          ? { ...options.remoteProject, projectGeneration: generation }
          : null;
      }
      setRemoteSaveWarning(null);
      return true;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      if (shareUrlAbortRef.current === controller) {
        shareUrlAbortRef.current = null;
      }
    }
  };

  // Returns an error message to surface, or null on success/abort. It does not
  // set the shared `actionError` itself, so each caller can route the failure to
  // its own surface (the toolbar's modal vs. the Browser panel's inline banner)
  // now that a single instance is shared across both.
  // The browser cannot reopen a file by the name it was saved under, so a local
  // recent entry on the web asks the user to pick the file again (GeoLibre#2921).
  const reopenRecentWithPicker = async (signal: AbortSignal): Promise<string | null> => {
    let result: OpenedProjectFile | null;
    try {
      result = await openProjectFile();
    } catch (error) {
      if (signal.aborted) return null;
      console.error("Failed to open recent project", error);
      return error instanceof Error ? error.message : t("toolbar.error.couldNotOpenRecentProject");
    }
    if (!result || signal.aborted) return null;
    try {
      const project = await resolveProjectXyzLayers(result.project, signal);
      if (signal.aborted || !confirmDiscardAttributeDrafts()) return null;
      loadProject(project, result.path);
      return null;
    } catch (error) {
      if (signal.aborted) return null;
      console.error("Failed to load recent project", error);
      return error instanceof Error ? error.message : t("toolbar.error.couldNotLoadRecentProject");
    }
  };

  const handleOpenRecent = async (path: string): Promise<string | null> => {
    if (!isTauri() && !isHttpUrl(path)) {
      // Cancel any previous open; stale picker results must not replace a newer
      // project selection.
      recentAbortRef.current?.abort();
      const controller = new AbortController();
      recentAbortRef.current = controller;
      // Called synchronously: Safari only opens a file picker inside the user gesture.
      return reopenRecentWithPicker(controller.signal).finally(() => {
        if (recentAbortRef.current === controller) {
          recentAbortRef.current = null;
        }
      });
    }
    // Cancel any previous in-flight open so rapid clicks cannot race and let a
    // stale fetch win by resolving last.
    recentAbortRef.current?.abort();
    const controller = new AbortController();
    recentAbortRef.current = controller;

    let result: Awaited<ReturnType<typeof openRecentProjectFile>>;

    try {
      result = await openRecentProjectFile(path, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return null;
      // Only drop the entry when the project is permanently gone; preserve it
      // for transient failures (network timeout, 5xx, momentary IO error).
      if (error instanceof RecentProjectGoneError) {
        forgetRecentProject(path);
      }
      console.error("Failed to open recent project", error);
      return error instanceof Error ? error.message : t("toolbar.error.couldNotOpenRecentProject");
    }

    try {
      const project = await resolveProjectXyzLayers(result.project, controller.signal);
      if (controller.signal.aborted || !confirmDiscardAttributeDrafts()) return null;
      loadProject(project, result.path);
      if (result.fromStoredCopy) {
        notify.warning(t("settings.startup.storedCopyWarning"), {
          dedupeKey: "stored-project-copy",
          durationMs: null,
        });
      }
      // `loadProject` moves this path to the front of the recent list, so in
      // "last" mode it is now the project the next launch will reopen. Without
      // this, reopening an older project from the recent list would leave the
      // copy on disk holding whichever project was opened through the picker
      // last, and the next cold start would find no copy matching the path it
      // resolves (GeoLibre#1948 review).
      rememberStartupProjectSnapshot(result.path, result.text);
      return null;
    } catch (error) {
      if (controller.signal.aborted) return null;
      console.error("Failed to load recent project", error);
      return error instanceof Error ? error.message : t("toolbar.error.couldNotLoadRecentProject");
    } finally {
      if (recentAbortRef.current === controller) {
        recentAbortRef.current = null;
      }
    }
  };

  // Build the current project from live store + map state and serialize it.
  // Shared by Save/Save As and the Share action so they all capture identical
  // project content (including the current map view and plugin state).
  const buildCurrentProject = (nameOverride?: string, layersOverride?: GeoLibreLayer[]) => {
    const state = useAppStore.getState();
    const defaultProjectName =
      nameOverride?.trim() || state.projectName.trim() || DEFAULT_PROJECT_NAME;
    const pluginProjectState = getPluginManager().getProjectState();
    // Record only the plugin URLs this project actually needs: the ones it
    // already declared, plus the manifest URLs behind the plugins it uses. A
    // plugin counts as used when it is active or has stored project state --
    // `mapControlPositions` is written for every plugin that reports a position,
    // so it says nothing about use.
    //
    // The author's remaining installed URLs are deliberately NOT merged in.
    // Doing so stamped every share with the full list, so recipients were
    // prompted to trust and execute third-party code the project never runs
    // (the prompt is scary by design, and firing it on irrelevant URLs trains
    // people to click through it), and the shared file disclosed exactly which
    // plugins the author had installed.
    const usedPluginIds = new Set([
      ...pluginProjectState.activePluginIds,
      ...Object.keys(pluginProjectState.settings ?? {}),
    ]);
    const pluginManifestUrls = mergeStringLists(
      state.projectPlugins?.manifestUrls ?? [],
      pluginManifestUrlsForIds(usedPluginIds),
    );
    const project = projectFromStore({
      projectName: defaultProjectName,
      mapView: mapControllerRef.current?.readView() ?? state.mapView,
      basemapStyleUrl: state.basemapStyleUrl,
      basemapVisible: state.basemapVisible,
      basemapOpacity: state.basemapOpacity,
      blankBackgroundColor: state.blankBackgroundColor,
      layers: layersOverride ?? state.layers,
      selectedLayerId: state.selectedLayerId,
      layerGroups: state.layerGroups,
      preferences: state.preferences,
      plugins: {
        ...pluginProjectState,
        manifestUrls: pluginManifestUrls,
      },
      legend: state.legend,
      printLayout: state.printLayout,
      storymap: state.storymap,
      models: state.models,
      processingHistory: state.processingHistory,
      obia: state.obiaWorkbench ?? undefined,
      widgets: state.widgets,
      appParameters: state.appParameters,
      bookmarks: state.bookmarks,
      bookmarkGroups: state.bookmarkGroups,
      dashboardColumns: state.dashboardColumns,
      mapLayout: state.mapLayout,
      secondaryMapViews: state.secondaryMapViews,
      primaryMapLabel: state.primaryMapLabel,
      primaryRenderer: state.primaryRenderer,
      styleLibrary: state.projectStyleLibrary,
      comments: state.comments,
      interaction: state.projectInteraction,
      metadata: state.metadata,
    });
    // The serialized text is deliberately not returned: every caller
    // re-serializes after redacting credentials, so producing it here doubled
    // the peak memory of a save for a project embedding large vector layers
    // (GeoLibre#1829).
    return {
      project,
      defaultProjectName,
      // Expose the path read from this same snapshot so callers don't take a
      // second `getState()` read that could be misread as a separate instant.
      projectPath: state.projectPath,
    };
  };

  // Serializing a project runs synchronously and throws `RangeError: Invalid
  // string length` once the text passes V8's ~536 MB string cap, which a
  // project embedding large vector layers can still reach. Unguarded, that
  // throw escaped `void handleSave()` as an unhandled rejection and Save
  // silently did nothing (GeoLibre#1829), so report it instead of returning
  // text. Returns null when the project could not be serialized.
  const serializeForSave = (project: GeoLibreProject): string | null => {
    try {
      return serializeProject(project);
    } catch (error) {
      console.error("Failed to serialize project", error);
      // Only the string-length cap means "too large"; anything else is a real
      // serialization bug and must not be filed under a size problem. Matching
      // on `RangeError` alone was too broad — a stack overflow raises one too,
      // and pointing that at PMTiles/FlatGeobuf would send the user chasing a
      // size problem they do not have.
      const tooLarge = isSerializationTooLargeError(error);
      // An Embed choice that produced an unwritable file must not be reused
      // silently, or every later save repeats this failure without showing the
      // prompt that offers Save without data (GeoLibre#3025).
      const remembered = saveChoicesRef.current;
      if (tooLarge && remembered?.vectorData === "embed") {
        saveChoicesRef.current = {
          ...remembered,
          vectorData: undefined,
          acknowledgedEmbedBytes: undefined,
        };
      }
      setActionError(
        tooLarge
          ? t("toolbar.error.projectTooLargeToSave")
          : t("toolbar.error.couldNotSaveProject"),
      );
      return null;
    }
  };

  // Ask whether to strip credentials (environment variables, geocoder keys,
  // layer tokens) before writing the file. The promise resolves when the user
  // picks an option in the dialog.
  const askStripCredentials = (count: number, promptProjectGeneration: number) =>
    new Promise<"strip" | "keep" | "cancel">((resolve) => {
      setCredentialStripPrompt({
        count,
        projectGeneration: promptProjectGeneration,
        resolve,
      });
    });

  const resolveCredentialStripPrompt = (choice: "strip" | "keep" | "cancel") =>
    settleCredentialStripPrompt(credentialStripPrompt, choice);

  // Ask whether to embed local vector layers' data in the saved file. Resolves
  // when the user picks an option in the dialog.
  const askEmbedVectorData = (
    count: number,
    bytes: number,
    desktop: boolean,
    promptProjectGeneration: number,
    hasGeometryEdits: boolean,
    editedCounts: {
      writableEditedCount: number;
      exportableEditedCount: number;
      editedExportableLayerIds: string[];
    },
  ) =>
    new Promise<EmbedVectorDataPromptChoice>((resolve) => {
      setEmbedVectorDataPrompt({
        count,
        hasGeometryEdits,
        writableEditedCount: editedCounts.writableEditedCount,
        exportableEditedCount: editedCounts.exportableEditedCount,
        editedExportableLayerIds: editedCounts.editedExportableLayerIds,
        bytes,
        desktop,
        allowFileReferences: canSaveVectorFileReferences(desktop, IS_MAS_BUILD),
        allowExportData: isExportDataAllowed(),
        projectGeneration: promptProjectGeneration,
        resolve,
      });
    });

  const resolveEmbedVectorDataPrompt = (choice: EmbedVectorDataPromptChoice) =>
    settleEmbedVectorDataPrompt(embedVectorDataPrompt, choice);

  // Builds the embed-mode layers: every local vector layer carries its own
  // features so the project is self-contained (portable to another machine or
  // share.geolibre.app). Add Vector Layer control layers get their features
  // materialized into `metadata.embeddedGeoJSON`; plain GeoJSON layers already
  // hold their `geojson`. The `localFileReloadable` flag is cleared so the
  // embedded data — not a file path that may not exist elsewhere — is what
  // restores. Used by the save dialog's Embed choice and by Share (always).
  const buildEmbeddedLayers = async (
    layers: GeoLibreLayer[],
    prebuilt?: Map<string, FeatureCollection>,
  ): Promise<GeoLibreLayer[]> => {
    // Reuse a map the caller already materialized (the Embed save path) so each
    // layer's features aren't read from the control twice, but materialize any
    // layer it doesn't cover — e.g. one added while the save dialog was open —
    // so a late addition still gets its data instead of being dropped.
    const embeddable = new Map(prebuilt);
    const uncovered = prebuilt ? layers.filter((layer) => !prebuilt.has(layer.id)) : layers;
    if (uncovered.length > 0) {
      for (const [id, collection] of await materializeEmbeddableVectorLayers(uncovered)) {
        embeddable.set(id, collection);
      }
    }
    return layers.map((layer) => {
      if (hasEditedGeometry(layer)) return embedEditedGeometry(layer);
      let metadata = layer.metadata;
      const collection = embeddable.get(layer.id);
      if (collection) metadata = { ...metadata, embeddedGeoJSON: collection };
      if (metadata.localFileReloadable === true) {
        const { localFileReloadable: _drop, ...rest } = metadata;
        metadata = rest;
      }
      return metadata === layer.metadata ? layer : { ...layer, metadata };
    });
  };

  // Sums the UTF-8 byte size of every local layer's features, for the embed
  // prompt's size warning. Vector control layers are materialized; plain
  // GeoJSON layers use their `geojson`. Measured feature by feature: a layer
  // loaded as tiles can serialize past the engine's string cap, and
  // stringifying it whole threw out of Save As before the prompt (which offers
  // saving without the data) could appear (GeoLibre#3025).
  const estimateEmbedBytes = (
    layers: GeoLibreLayer[],
    embeddable: Map<string, FeatureCollection>,
  ): number => {
    let bytes = 0;
    for (const collection of embeddable.values()) {
      bytes += featureCollectionByteLength(collection);
    }
    for (const layer of layers) {
      if (!embeddable.has(layer.id) && isReloadableLocalFileLayer(layer)) {
        if (layer.geojson) {
          bytes += featureCollectionByteLength(layer.geojson);
        } else {
          const batch = resolveLayerGeoArrow(layer);
          if (batch) bytes += estimateGeoArrowSerializedGeoJsonBytes(batch);
        }
      }
    }
    return bytes;
  };

  // Decides how a save serializes local vector layers. On the web they can only
  // be embedded (no filesystem path), so the prompt offers Embed or Save
  // without data. On desktop they can also be saved as file references that
  // reload from disk on reopen, so the prompt offers Embed or Save file
  // references. The Mac App Store build is the exception: its sandbox drops
  // access to user-selected files once the process exits, so references cannot
  // reload and Embed is the only durable mode (see the guard below). Returns
  // the layers override to serialize (plus an optional `onProjectSaved` commit
  // callback that runs only after the project file write succeeds), an empty
  // result to use the live layers as-is, or "cancel" to abort the save.
  const resolveLayersForSave = async (): Promise<
    { layers?: GeoLibreLayer[]; onProjectSaved?: () => void } | "cancel"
  > => {
    const state = useAppStore.getState();
    const embeddable = await materializeEmbeddableVectorLayers(state.layers);
    if (useAppStore.getState().projectGeneration !== state.projectGeneration) return "cancel";
    const editedLayers = state.layers.filter(hasEditedGeometry);
    for (const layer of editedLayers) {
      const geojson = materializeLayerGeoJson(layer);
      if (geojson) embeddable.set(layer.id, geojson);
    }
    const localFileLayers = isTauri()
      ? state.layers.filter(
          (layer) => isReloadableLocalFileLayer(layer) && !embeddable.has(layer.id),
        )
      : [];
    if (embeddable.size === 0 && localFileLayers.length === 0) return {};

    const count = embeddable.size + localFileLayers.length;
    const bytes = estimateEmbedBytes(state.layers, embeddable);
    const remembered = saveChoicesForProject(saveChoicesRef.current, state.projectGeneration);
    saveChoicesRef.current = remembered;
    // A remembered Embed choice stays silent until the project crosses the
    // large-data warning threshold, and again whenever the data outgrows the
    // size that was acknowledged. A remembered Save without data stays silent
    // only for the layers whose data the user accepted losing. Both are
    // material risks that deserve a fresh confirmation even though the ordinary
    // per-project choice is remembered. Geometry edits also need embedding on
    // desktop: file references would reload the original geometries.
    const discardedLayerIds = isTauri()
      ? editedLayers.map((layer) => layer.id)
      : [...embeddable.keys()];
    const reusableChoice = reusableVectorDataChoice(remembered, {
      embedBytes: bytes,
      warningBytes: LARGE_EMBED_WARNING_BYTES,
      discardedLayerIds,
      editedLayerIds: editedLayers.map((layer) => layer.id),
    });
    // A remembered choice the durability guard below would have to override is
    // not reusable: silently upgrading it to Embed would skip the prompt, and
    // with it both the large-data warning and the acknowledged-size bookkeeping
    // that a silent reuse deliberately leaves alone.
    const rememberedVectorChoice =
      reusableChoice !== undefined &&
      durableVectorDataChoice(reusableChoice, IS_MAS_BUILD) !== reusableChoice
        ? undefined
        : reusableChoice;
    const writableEditedCandidates = listWritableLayerCandidates(editedLayers, {
      collaboration: state.collaboration,
      geometryEditLayerId: getGeometryEditTargetLayerId(),
      attributeTableDrafts: state.ui.attributeTableDrafts,
      projectGeneration: state.projectGeneration,
    }).filter((candidate) => !candidate.disabledReason);
    const editedExportableLayerIds = editedLayers
      .filter(isExportableGeojsonLayer)
      .map((layer) => layer.id);
    const requestedChoice: EmbedVectorDataPromptChoice =
      rememberedVectorChoice ??
      (await askEmbedVectorData(
        count,
        bytes,
        isTauri(),
        state.projectGeneration,
        editedLayers.length > 0,
        {
          writableEditedCount: writableEditedCandidates.length,
          exportableEditedCount: editedExportableLayerIds.length,
          editedExportableLayerIds,
        },
      ));
    // A project can be opened while a prompt is visible. Do not apply that
    // prompt's answer to the replacement project or continue saving stale data.
    if (useAppStore.getState().projectGeneration !== state.projectGeneration) return "cancel";

    if (requestedChoice === "overwrite-sources") {
      const summary = await runSerializedLayerWrite(async () => {
        if (useAppStore.getState().projectGeneration !== state.projectGeneration) {
          return null;
        }
        const liveState = useAppStore.getState();
        const liveEdited = liveState.layers.filter(hasEditedGeometry);
        const targets = listWritableLayerCandidates(liveEdited, {
          collaboration: liveState.collaboration,
          geometryEditLayerId: getGeometryEditTargetLayerId(),
          attributeTableDrafts: liveState.ui.attributeTableDrafts,
          projectGeneration: state.projectGeneration,
        })
          .filter((candidate) => !candidate.disabledReason)
          .map((candidate) => candidate.layer);
        return saveLayerEditsBatch(targets, {
          map: mapControllerRef.current?.getMap() ?? undefined,
          t,
          projectGeneration: state.projectGeneration,
        });
      });
      if (
        !summary ||
        summary.aborted ||
        useAppStore.getState().projectGeneration !== state.projectGeneration
      ) {
        return "cancel";
      }
      if (summary.succeeded > 0) {
        notify.success(t("toolbar.item.saveLayerEditsSuccess", { count: summary.succeeded }), {
          dedupeKey: "save-layer-edits",
        });
      }
      if (summary.warnings > 0) {
        const warningDetails = summary.results
          .filter((item) => item.status === "warning")
          .map((item) => `${item.layerName}: ${item.message}`)
          .join("; ");
        notify.warning(
          t("toolbar.item.saveLayerEditsWarnings", {
            count: summary.warnings,
            details: warningDetails,
          }),
          { dedupeKey: "save-layer-edits-warnings" },
        );
      }
      if (summary.failed > 0) {
        const details = summary.results
          .filter((item) => item.status === "error")
          .map((item) => `${item.layerName}: ${item.message}`)
          .join("; ");
        setActionError(t("toolbar.error.saveLayerEditsFailed", { count: summary.failed, details }));
        return "cancel";
      }
      const layers = useAppStore.getState().layers.map((layer) => {
        if (hasEditedGeometry(layer)) return embedEditedGeometry(layer);
        if (isReloadableLocalFileLayer(layer)) {
          return { ...layer, metadata: { ...layer.metadata, localFileReloadable: true } };
        }
        const collection = embeddable.get(layer.id);
        if (collection && layer.metadata.localFileReloadable !== true) {
          return { ...layer, metadata: { ...layer.metadata, embeddedGeoJSON: collection } };
        }
        return layer;
      });
      return { layers };
    }

    if (requestedChoice === "save-copies") {
      if (!isExportDataAllowed()) return "cancel";
      const directory = await pickLocalDirectory();
      if (!directory || useAppStore.getState().projectGeneration !== state.projectGeneration) {
        return "cancel";
      }
      const liveLayers = useAppStore.getState().layers;
      const liveEditedIds = new Set(liveLayers.filter(hasEditedGeometry).map((layer) => layer.id));
      const copyResult = await saveGeojsonCopiesToDirectory(liveLayers, directory, {
        map: mapControllerRef.current?.getMap() ?? undefined,
        layerIds: liveEditedIds,
        projectGeneration: state.projectGeneration,
        preserveHiddenFields: true,
        abortOnBlockedDrafts: true,
        fallbackErrorMessage: t("toolbar.error.couldNotSaveLayerCopies"),
      });
      if (
        copyResult.aborted ||
        useAppStore.getState().projectGeneration !== state.projectGeneration
      ) {
        return "cancel";
      }
      if (
        copyResult.errors.length > 0 ||
        copyResult.blockedDraftLayers.length > 0 ||
        copyResult.written.length === 0
      ) {
        if (copyResult.written.length > 0) {
          notify.info(t("toolbar.item.saveCopiesWritten", { count: copyResult.written.length }), {
            dedupeKey: "save-layer-copies",
          });
        }
        const details = [
          ...copyResult.errors.map((err) =>
            err.message ? `${err.layerName}: ${err.message}` : err.layerName,
          ),
          ...(copyResult.blockedDraftLayers.length > 0
            ? [
                t("toolbar.item.geojsonZipBlockedDrafts", {
                  count: copyResult.blockedDraftLayers.length,
                  names: copyResult.blockedDraftLayers.join(", "),
                }),
              ]
            : []),
        ].join(" ");
        setActionError(details || t("toolbar.error.couldNotSaveLayerCopies"));
        return "cancel";
      }
      const writtenByLayerId = new Map(
        copyResult.written.map((item) => [
          item.layerId,
          {
            path: item.path,
            capturedGeojson: item.capturedGeojson,
            capturedDatasetId: item.capturedDatasetId,
          },
        ]),
      );
      const currentLiveLayers = useAppStore.getState().layers;
      const postCopyEditedIds = new Set(
        currentLiveLayers.filter(hasEditedGeometry).map((layer) => layer.id),
      );
      const updatedLive = applyExternalCopyReferences(currentLiveLayers, writtenByLayerId);
      const repointedIds = new Set<string>();
      for (const next of updatedLive) {
        const target = writtenByLayerId.get(next.id);
        if (
          target &&
          next.sourcePath === target.path &&
          next.metadata.localFileReloadable === true
        ) {
          repointedIds.add(next.id);
        }
      }
      // Defer retargeting the live store layers until after the project file
      // write succeeds so a cancelled or failed save leaves live state intact.
      const onProjectSaved = () => {
        if (useAppStore.getState().projectGeneration !== state.projectGeneration) return;
        const liveAtCommit = useAppStore.getState().layers;
        const updatedAtCommit = applyExternalCopyReferences(liveAtCommit, writtenByLayerId);
        useAppStore.setState({
          layers: liveAtCommit.map((layer, index) => {
            const next = updatedAtCommit[index];
            const target = writtenByLayerId.get(layer.id);
            if (
              !next ||
              !target ||
              next.sourcePath !== target.path ||
              next.metadata.localFileReloadable !== true
            ) {
              return layer;
            }
            return {
              ...layer,
              sourcePath: next.sourcePath,
              metadata: next.metadata,
            };
          }),
        });
      };
      notify.success(t("toolbar.item.saveCopiesWritten", { count: copyResult.written.length }), {
        dedupeKey: "save-layer-copies",
      });
      const layers = updatedLive.map((layer) => {
        if (
          !postCopyEditedIds.has(layer.id) &&
          !repointedIds.has(layer.id) &&
          isReloadableLocalFileLayer(layer)
        ) {
          return { ...layer, metadata: { ...layer.metadata, localFileReloadable: true } };
        }
        const collection = embeddable.get(layer.id);
        if (collection && layer.metadata.localFileReloadable !== true) {
          return { ...layer, metadata: { ...layer.metadata, embeddedGeoJSON: collection } };
        }
        return layer;
      });
      return { layers, onProjectSaved };
    }

    // A Mac App Store app receives temporary access to user-selected files.
    // That access expires when the sandboxed process exits, so a path-only
    // project cannot restore its local vectors after the next launch. Embed is
    // the only durable save mode there. Keep this guard behind the dialog as
    // well, so an old remembered "reference" choice cannot bypass it.
    const choice = durableVectorDataChoice(requestedChoice, IS_MAS_BUILD);
    if (choice === "cancel") return "cancel";
    saveChoicesRef.current = rememberProjectSaveChoices(
      saveChoicesRef.current,
      state.projectGeneration,
      {
        vectorData: choice,
        // Only a size the user was actually shown extends the allowance; a
        // silent reuse must not ratchet it up (or down) on its own.
        acknowledgedEmbedBytes:
          rememberedVectorChoice === undefined &&
          choice === "embed" &&
          bytes >= LARGE_EMBED_WARNING_BYTES
            ? bytes
            : remembered.acknowledgedEmbedBytes,
        // Likewise, only an answered prompt widens the set of layers the user
        // has agreed to lose.
        discardedVectorLayerIds:
          rememberedVectorChoice === undefined && choice === "noembed"
            ? discardedLayerIds
            : remembered.discardedVectorLayerIds,
      },
    );

    if (choice === "embed") {
      // Reuse the map already materialized for the size estimate.
      return {
        layers: await buildEmbeddedLayers(useAppStore.getState().layers, embeddable),
      };
    }

    // "noembed": on the web this saves without local data; on desktop it saves
    // file references where available. Edited WFS layers cannot be represented
    // by a file reference, so this choice intentionally saves the live service
    // URL and drops the locally edited collection.
    let changed = false;
    if (!isTauri()) {
      const layers = useAppStore.getState().layers.map((layer) => {
        const savedLayer = discardEditedWfsGeometry(layer);
        if (savedLayer !== layer) changed = true;
        return savedLayer;
      });
      return changed ? { layers } : {};
    }
    const layers = useAppStore.getState().layers.map((layer) => {
      if (hasEditedGeometry(layer) && !isReloadableLocalFileLayer(layer)) {
        const savedLayer = discardEditedWfsGeometry(layer);
        if (savedLayer !== layer) changed = true;
        return savedLayer;
      }
      // Plain GeoJSON with an absolute path → reference (drop the embedded copy).
      if (isReloadableLocalFileLayer(layer)) {
        changed = true;
        return {
          ...layer,
          metadata: { ...layer.metadata, localFileReloadable: true },
        };
      }
      // An Add Vector Layer control layer already carrying a path references it
      // as-is; one without a path can't be referenced, so embed its features.
      const collection = embeddable.get(layer.id);
      if (collection && layer.metadata.localFileReloadable !== true) {
        changed = true;
        return {
          ...layer,
          metadata: { ...layer.metadata, embeddedGeoJSON: collection },
        };
      }
      return layer;
    });
    return changed ? { layers } : {};
  };

  // Builds the current project with all local vector data embedded, for sharing.
  // A shared project is opened on another machine (or in the browser) where the
  // original files do not exist, so it must be self-contained — never file
  // references. Used by the Share dialog.
  const buildEmbeddedProject = async (nameOverride?: string) => {
    const layers = (await buildEmbeddedLayers(useAppStore.getState().layers)).map(
      // A save leaves a URL-referenced GeoJSON layer's downloaded features out;
      // a self-contained export carries them. An unmarked copy is embedded.
      (layer) =>
        layer.geojson && isFetchedGeoJson(layer.geojson)
          ? { ...layer, geojson: { ...layer.geojson } }
          : layer,
    );
    return buildCurrentProject(nameOverride, layers);
  };

  // Ask the user to name the file. Used only when saving falls back to a browser
  // download (no File System Access picker), where the name is the only thing
  // the user can control. The caller supplies the dialog copy so the same prompt
  // serves both project saves and HTML exports. Resolves with the name, or null
  // if cancelled.
  const askSaveName = (
    defaultName: string,
    labels: Omit<SaveNamePrompt, "projectGeneration" | "resolve">,
    promptProjectGeneration: number,
  ) =>
    new Promise<string | null>((resolve) => {
      setSaveNameInput(defaultName);
      setSaveNamePrompt({
        projectGeneration: promptProjectGeneration,
        resolve,
        ...labels,
      });
    });

  const submitSaveNamePrompt = (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    settleSaveNamePrompt(saveNamePrompt, saveNameInput);
  };

  const cancelSaveNamePrompt = () => settleSaveNamePrompt(saveNamePrompt, null);

  const askRemoteSignIn = (shareHost: string, promptProjectGeneration: number) =>
    new Promise<boolean>((resolve) => {
      setRemoteSignInPrompt({
        projectGeneration: promptProjectGeneration,
        shareHost,
        oauthSupported: supportsShareOAuth(),
        resolve,
      });
    });

  /**
   * The message shown when saving a project to the share server fails.
   *
   * @param error - The error the save threw.
   * @param shareHost - The share host label named in the unauthorized message.
   * @returns A translated, user-facing error message.
   */
  const shareSaveErrorMessage = (error: unknown, shareHost: string): string =>
    error instanceof ShareOAuthError
      ? t(shareOAuthErrorKey(error.code))
      : error instanceof ShareUploadError && error.code === "unauthorized"
        ? t(supportsShareOAuth() ? "gallery.errorUnauthorizedOAuth" : "gallery.errorUnauthorized", {
            shareHost,
          })
        : isSerializationTooLargeError(error)
          ? t("toolbar.error.projectTooLargeToSave")
          : error instanceof Error
            ? error.message
            : t("toolbar.error.couldNotSaveProject");

  // Saving back to an editable shared project writes the version every group
  // member opens, so it is built like Share: local vector data is embedded (never
  // file references) and credentials are redacted. The local-save prompts do not
  // apply, since neither choice can be honoured on the server.
  const saveBackToShare = async (
    remoteProject: RemoteSharedProjectTarget & { projectGeneration: number },
    saveProjectGeneration: number,
  ): Promise<boolean> => {
    // Unembedded snapshot, compared after the upload to tell whether the user
    // changed the project while the save was in flight.
    const startContent = serializeForSave(
      excludeHiddenFieldsFromProject(buildCurrentProject().project),
    );
    if (startContent === null) return false;
    try {
      const { project } = await buildEmbeddedProject();
      if (useAppStore.getState().projectGeneration !== saveProjectGeneration) return false;
      const contentToSave = serializeForSave(
        redactProjectCredentials(excludeHiddenFieldsFromProject(project)).project,
      );
      if (contentToSave === null) return false;
      // Re-resolved per save: an OAuth access token captured at open time
      // may have expired; `remoteProject.token` is the personal-token fallback.
      const token = await resolveShareRequestToken(remoteProject.token, remoteProject.baseUrl);
      if (
        remoteProject !== remoteProjectRef.current ||
        (remoteProject.oauthSessionRevision !== undefined &&
          remoteProject.oauthSessionRevision !== useShareOAuthStore.getState().sessionRevision)
      )
        return false;
      const updated = await updateSharedProjectContent({
        token,
        projectId: remoteProject.id,
        content: contentToSave,
        expectedVersion: remoteProject.versionCount,
        baseUrl: remoteProject.baseUrl,
      });
      if (
        useAppStore.getState().projectGeneration !== saveProjectGeneration ||
        remoteProject !== remoteProjectRef.current ||
        (remoteProject.oauthSessionRevision !== undefined &&
          remoteProject.oauthSessionRevision !== useShareOAuthStore.getState().sessionRevision)
      )
        return false;
      const updatedRemoteProject = {
        ...remoteProject,
        versionCount: updated.versionCount,
      };
      remoteProjectRef.current = updatedRemoteProject;

      // The upload already succeeded, so a failure here must not report an
      // error; it only leaves the project marked unsaved.
      let liveContent: string | null = null;
      try {
        liveContent = serializeProject(
          excludeHiddenFieldsFromProject(buildCurrentProject().project),
        );
      } catch (error) {
        console.error("Failed to compare the saved shared project", error);
      }
      if (liveContent && sharedProjectContentMatches(startContent, liveContent)) {
        markSaved();
        recordExplicitProjectSave();
      }
      setRemoteSaveWarning(updated.warning ? updatedRemoteProject : null);
      // The shared copy cannot carry local raster data either.
      notifyUnsavedLocalRasters(project.layers);
      return true;
    } catch (error) {
      console.error("Failed to update shared project", error);
      setActionError(shareSaveErrorMessage(error, shareHostLabel()));
      return false;
    }
  };

  const createProjectOnShare = async (saveProjectGeneration: number): Promise<boolean> => {
    const shareBaseUrl = resolveShareBaseUrl();
    if (!shareBaseUrl) return false;
    const hostLabel = shareHostLabel();

    // 1. Resolve token
    let oauthSessionRevision = supportsShareOAuth()
      ? useShareOAuthStore.getState().sessionRevision
      : undefined;
    let personalToken = (
      useDesktopSettingsStore.getState().desktopSettings.shareToken ?? ""
    ).trim();
    let token = "";
    try {
      token = await resolveShareRequestToken(personalToken, shareBaseUrl);
    } catch {
      token = "";
    }
    if (useAppStore.getState().projectGeneration !== saveProjectGeneration) return false;

    // 2. Sign-in prompt if needed
    if (!token) {
      const signedIn = await askRemoteSignIn(hostLabel, saveProjectGeneration);
      if (!signedIn || useAppStore.getState().projectGeneration !== saveProjectGeneration) {
        return false;
      }
      oauthSessionRevision = supportsShareOAuth()
        ? useShareOAuthStore.getState().sessionRevision
        : undefined;
      personalToken = (useDesktopSettingsStore.getState().desktopSettings.shareToken ?? "").trim();
      try {
        token = await resolveShareRequestToken(personalToken, shareBaseUrl);
      } catch {
        token = "";
      }
      if (!token || useAppStore.getState().projectGeneration !== saveProjectGeneration) {
        if (!token) setActionError(t("share.oauthFailed"));
        return false;
      }
    }

    // 3. Name prompt
    const { defaultProjectName } = buildCurrentProject();
    const currentName = useAppStore.getState().projectName.trim();
    const promptDefaultName =
      currentName && currentName !== DEFAULT_PROJECT_NAME ? currentName : defaultProjectName;
    const chosen = await askSaveName(
      promptDefaultName,
      {
        title: t("toolbar.remoteSave.saveTitle"),
        description: t("toolbar.remoteSave.saveDesc", { shareHost: hostLabel }),
        label: t("toolbar.item.saveProjectFileName"),
        placeholder: t("toolbar.item.saveProjectFileNamePlaceholder"),
      },
      saveProjectGeneration,
    );
    if (chosen === null || useAppStore.getState().projectGeneration !== saveProjectGeneration) {
      return false;
    }
    const chosenTitle = chosen.trim().replace(/\.(geolibre\.json|geolibre|json)$/i, "");
    if (!chosenTitle) return false;

    // Unembedded snapshot, compared after the upload to tell whether the user
    // changed the project while the save was in flight.
    const startContent = serializeForSave(
      excludeHiddenFieldsFromProject(buildCurrentProject(chosenTitle).project),
    );

    // 4. Build
    let projectContent: string | null = null;
    let builtLayers: GeoLibreLayer[] = [];
    try {
      const built = await buildEmbeddedProject(chosenTitle);
      if (useAppStore.getState().projectGeneration !== saveProjectGeneration) return false;
      builtLayers = built.project.layers;
      const redacted = redactProjectCredentials(excludeHiddenFieldsFromProject(built.project));
      projectContent = serializeForSave(redacted.project);
    } catch (error) {
      console.error("Failed to prepare project for server save", error);
      setActionError(
        isSerializationTooLargeError(error)
          ? t("toolbar.error.projectTooLargeToSave")
          : t("toolbar.error.couldNotSaveProject"),
      );
      return false;
    }
    if (
      projectContent === null ||
      useAppStore.getState().projectGeneration !== saveProjectGeneration
    ) {
      return false;
    }

    // 5. POST to server
    try {
      const uploaded = await uploadProjectToShare({
        token,
        filename: ensureProjectFileName(chosenTitle),
        content: projectContent,
        visibility: "private",
        baseUrl: shareBaseUrl,
      });
      if (!uploaded.id) {
        throw new Error(t("toolbar.remoteSave.noProjectId"));
      }
      // The upload succeeded, but linking it to a project that was switched
      // away or to a changed sign-in would be wrong. Say where it went, so the
      // next Save is not a silent duplicate.
      if (
        useAppStore.getState().projectGeneration !== saveProjectGeneration ||
        (oauthSessionRevision !== undefined &&
          oauthSessionRevision !== useShareOAuthStore.getState().sessionRevision)
      ) {
        setActionError(
          t("toolbar.remoteSave.uploadedNotLinked", { name: chosenTitle, shareHost: hostLabel }),
        );
        return false;
      }
      const liveProjectName = useAppStore.getState().projectName;
      if (
        liveProjectName.trim() === currentName ||
        !liveProjectName.trim() ||
        liveProjectName === DEFAULT_PROJECT_NAME
      ) {
        useAppStore.getState().setProjectName(chosenTitle);
      }
      setProjectPath(null);
      remoteProjectRef.current = {
        id: uploaded.id,
        versionCount: uploaded.versionCount,
        canEdit: true,
        token: personalToken,
        baseUrl: shareBaseUrl,
        oauthSessionRevision,
        projectGeneration: useAppStore.getState().projectGeneration,
      };
      setRemoteSaveWarning(null);

      let liveContent: string | null = null;
      try {
        liveContent = serializeProject(
          excludeHiddenFieldsFromProject(buildCurrentProject().project),
        );
      } catch (error) {
        console.error("Failed to compare the saved shared project", error);
      }
      if (startContent && liveContent && sharedProjectContentMatches(startContent, liveContent)) {
        markSaved();
        recordExplicitProjectSave();
      }
      notifyUnsavedLocalRasters(builtLayers);
      return true;
    } catch (error) {
      console.error("Failed to create project on share server", error);
      setActionError(shareSaveErrorMessage(error, hostLabel));
      return false;
    }
  };

  // Saving moves credentials to the device-wide keychain before the file is
  // written, so the prompt below has nothing to ask about. A save that never
  // writes (cancelled prompt or picker, failed write, a project switched in
  // meanwhile) puts the previous values back, so it cannot replace the value
  // other projects on this device use.
  const runSaveProject = async (options?: { saveAs?: boolean }): Promise<boolean> => {
    const credentials: SaveCredentials = {
      rollback: null,
      written: false,
      stripped: false,
      keptPlaintext: false,
    };
    try {
      return await saveProjectWithCredentials(options, credentials);
    } finally {
      // Awaited so saveProject's overlapping-save guard stays held until the
      // shared values are back, and a later save starts from them.
      if (
        credentials.rollback &&
        (!credentials.written || (!credentials.stripped && credentials.keptPlaintext)) &&
        !(await rememberProjectCredentials(credentials.rollback))
      ) {
        console.error("[GeoLibre] Could not restore stored project credentials", {
          accounts: Object.keys(credentials.rollback),
        });
        setActionError(t("toolbar.error.credentialRollbackFailed"));
      }
    }
  };

  const saveProjectWithCredentials = async (
    options: { saveAs?: boolean } | undefined,
    credentials: SaveCredentials,
  ): Promise<boolean> => {
    const saveProjectGeneration = useAppStore.getState().projectGeneration;
    const remoteProject = remoteProjectRef.current;
    if (
      !options?.saveAs &&
      remoteProject?.canEdit &&
      remoteProject.projectGeneration === saveProjectGeneration
    ) {
      return saveBackToShare(remoteProject, saveProjectGeneration);
    }
    if (resolveProjectStorage() === "server") {
      return createProjectOnShare(saveProjectGeneration);
    }
    // Offer to embed local vector data (or, on desktop, save file references)
    // first, so the serialized content below reflects the user's choice.
    let layersForSave: Awaited<ReturnType<typeof resolveLayersForSave>>;
    try {
      layersForSave = await resolveLayersForSave();
    } catch (error) {
      // Materializing or measuring the local vector data can fail (a read
      // error, or data past the engine's string cap). Unreported, the throw
      // escaped as an unhandled rejection and Save As did nothing (GeoLibre#3025).
      console.error("Failed to prepare local vector data for saving", error);
      setActionError(
        isSerializationTooLargeError(error)
          ? t("toolbar.error.projectTooLargeToSave")
          : t("toolbar.error.couldNotSaveProject"),
      );
      return false;
    }
    if (
      layersForSave === "cancel" ||
      useAppStore.getState().projectGeneration !== saveProjectGeneration
    ) {
      return false;
    }
    const { project, defaultProjectName, projectPath } = buildCurrentProject(
      undefined,
      layersForSave.layers,
    );
    // Desktop: geocoding keys and uniquely named secret environment variables
    // move to the OS keychain. Ambiguous rows and
    // failed keychain writes fall through to the keep/strip prompt below, so
    // the user neither writes plaintext silently nor loses the value.
    let projectForSave = project;
    if (projectCredentialsInKeychain()) {
      const split = splitProjectCredentials(project);
      const rollback = projectCredentialRollback(split.secrets);
      if (Object.keys(rollback).length > 0) credentials.rollback = rollback;
      if (await rememberProjectCredentials(split.secrets)) {
        projectForSave = split.project;
        credentials.stripped = true;
      }
      if (useAppStore.getState().projectGeneration !== saveProjectGeneration) return false;
    }
    // Remaining credentials are serialized in plain text for a local project
    // that needs them. Make keeping them an explicit choice and use the same
    // central redaction pass as every external egress.
    let contentToSave: string | null;
    const projectToEgress = excludeHiddenFieldsFromProject(projectForSave);
    const redacted = redactProjectCredentials(projectToEgress);
    if (redacted.redactedPaths.length > 0) {
      const remembered = saveChoicesForProject(saveChoicesRef.current, saveProjectGeneration);
      saveChoicesRef.current = remembered;
      const rememberedCredentialChoice = reusableCredentialChoice(remembered, {
        fingerprints: redacted.redactedFingerprints,
        hasUnfingerprintable: redacted.hasUnfingerprintableCredential,
      });
      const choice =
        rememberedCredentialChoice ??
        (await askStripCredentials(redacted.redactedCount, saveProjectGeneration));
      if (choice === "cancel") return false;
      // Keep writes the plaintext into the file, so a partial keychain write
      // is redundant and is undone. Strip leaves the keychain as the only copy.
      credentials.keptPlaintext = choice === "keep";
      if (useAppStore.getState().projectGeneration !== saveProjectGeneration) return false;
      saveChoicesRef.current = rememberProjectSaveChoices(
        saveChoicesRef.current,
        saveProjectGeneration,
        {
          credentials: choice,
          // Keep covers exactly the credentials the user was asked about, so a
          // later save that would write a different secret asks again.
          keptCredentialFingerprints:
            rememberedCredentialChoice === undefined && choice === "keep"
              ? redacted.redactedFingerprints
              : remembered.keptCredentialFingerprints,
        },
      );
      contentToSave = serializeForSave(choice === "strip" ? redacted.project : projectToEgress);
    } else {
      contentToSave = serializeForSave(projectToEgress);
    }
    if (contentToSave === null) return false;

    // Projects opened from a URL have no writable path, so both Save and
    // Save As fall back to the save dialog for them.
    const existingLocalPath = projectPath && !isHttpUrl(projectPath) ? projectPath : null;
    // Browsers without the File System Access picker (Firefox, Safari) can only
    // download under a fixed name, so Save As (and a first Save) would otherwise
    // reuse a default name — exactly the bug users hit. Prompt for the name so
    // they can choose it; later in-place Saves reuse the chosen name silently.
    const untitledLabel = t("toolbar.item.untitledProject");
    let saveName = `${suggestedProjectName(defaultProjectName, untitledLabel)}.geolibre`;
    const promptForName =
      browserSaveFallsBackToDownload() && (options?.saveAs === true || !existingLocalPath);
    if (promptForName) {
      const chosen = await askSaveName(
        saveName,
        {
          title: t("toolbar.item.saveProjectAsTitle"),
          description: t("toolbar.item.saveProjectAsDesc"),
          label: t("toolbar.item.saveProjectFileName"),
          placeholder: t("toolbar.item.saveProjectFileNamePlaceholder"),
        },
        saveProjectGeneration,
      );
      if (chosen === null) return false;
      saveName = ensureProjectFileName(chosen);
    }
    if (useAppStore.getState().projectGeneration !== saveProjectGeneration) return false;
    let path: string | null;
    try {
      path =
        !options?.saveAs && existingLocalPath
          ? await saveProjectFileToPath(contentToSave, existingLocalPath, saveName)
          : await saveProjectFile(
              contentToSave,
              promptForName ? saveName : (existingLocalPath ?? saveName),
            );
    } catch (error) {
      console.error("Failed to save project", error);
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotSaveProject"),
      );
      return false;
    }
    if (!path) return false;
    credentials.written = true;
    // A native picker can remain open while another project arrives through an
    // external action. The old project may have been written successfully, but
    // never attach its path or saved state to the replacement project.
    if (useAppStore.getState().projectGeneration !== saveProjectGeneration) return false;
    layersForSave.onProjectSaved?.();
    setProjectPath(path);
    rememberRecentProject({
      path,
      name: project.name,
      openedAt: new Date().toISOString(),
    });
    // An ordinary Save that landed somewhere else is Android refusing to write
    // the picked document and the save dialog creating a new one in its place
    // (GeoLibre#1833). Move a startup preference pinned to the old document
    // across, or it keeps naming one nothing can open again. Before the copy
    // below, so that copy lands in the slot the moved preference resolves to.
    const startupSettings = useDesktopSettingsStore.getState().desktopSettings;
    const movedStartup = options?.saveAs
      ? null
      : startupSettingsAfterForcedSaveAs(startupSettings.startup, existingLocalPath, path);
    if (movedStartup) {
      useDesktopSettingsStore
        .getState()
        .setDesktopSettings({ ...startupSettings, startup: movedStartup });
    }
    // Refresh the restorable copy so a startup restore reopens what was just
    // saved rather than the state the project was opened in.
    rememberStartupProjectSnapshot(path, contentToSave);
    markSaved();
    recordExplicitProjectSave();
    // A local raster's data cannot go in the file, so it would vanish on reopen.
    notifyUnsavedLocalRasters(project.layers);
    return true;
  };

  // Serialize saves so overlapping invocations cannot clobber a pending prompt.
  const saveProject = async (options?: { saveAs?: boolean }): Promise<boolean> => {
    if (isSavingRef.current) return false;
    isSavingRef.current = true;
    try {
      return await runSaveProject(options);
    } finally {
      isSavingRef.current = false;
    }
  };

  const handleSave = () => saveProject();
  const handleSaveAs = () => saveProject({ saveAs: true });
  // The desktop window's title-bar X asks before dropping unsaved work.
  const windowCloseGuard = useWindowCloseGuard(handleSave);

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
      if (useAppStore.getState().projectGeneration !== exportProjectGeneration) return false;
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
      if (result.errors.length > 0) {
        const details = result.errors
          .map((err) => (err.message ? `${err.layerName}: ${err.message}` : err.layerName))
          .join("; ");
        setActionError(details || t("toolbar.error.couldNotSaveLayerCopies"));
        return false;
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
    try {
      const importProjectGeneration = useAppStore.getState().projectGeneration;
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
      console.error("Failed to import layer styles", error);
      setActionError(
        error instanceof Error ? error.message : t("toolbar.error.couldNotImportLayerStyles"),
      );
    }
  };

  // Open-change handler for the Open-from-URL dialog; aborts an in-flight fetch
  // and resets the form when the dialog closes.
  const handleProjectUrlDialogOpenChange = (open: boolean) => {
    setProjectUrlDialogOpen(open);
    if (!open) {
      projectUrlAbortRef.current?.abort();
      projectUrlAbortRef.current = null;
      setProjectUrl("");
      setProjectUrlError(null);
      setProjectUrlLoading(false);
    }
  };

  const handleDuplicate = () => {
    if (!confirmDiscardAttributeDrafts()) return;
    const { project } = buildCurrentProject();
    const duplicated = detachProjectCopy(project, { nameSuffix: "(copy)" });
    // A copy of what is already on screen, so its basemap needs no confirmation.
    loadProject(duplicated, null, { trustBasemap: true });
    useAppStore.setState({ isDirty: true });
  };

  return {
    actionError,
    setActionError,
    droppedProjectPrompt,
    droppedProjectSaving,
    resolveDroppedProjectPrompt,
    ...windowCloseGuard,
    qgisImportWarnings,
    setQgisImportWarnings,
    qgisImportFormNotes,
    setQgisImportFormNotes,
    qgisImportStyleNotes,
    setQgisImportStyleNotes,
    arcgisImportReport,
    arcgisMapPrompt,
    settleArcgisMapPrompt: (index: number | null) => settleArcgisMapPrompt(arcgisMapPrompt, index),
    remoteSaveWarning,
    clearRemoteSaveWarning: () => setRemoteSaveWarning(null),
    projectUrlDialogOpen,
    setProjectUrlDialogOpen,
    handleProjectUrlDialogOpenChange,
    projectUrl,
    setProjectUrl,
    projectUrlError,
    setProjectUrlError,
    projectUrlLoading,
    saveTemplateDialogOpen,
    setSaveTemplateDialogOpen,
    handleDuplicate,
    handleSaveAsTemplate: () => setSaveTemplateDialogOpen(true),
    credentialStripPrompt,
    resolveCredentialStripPrompt,
    embedVectorDataPrompt,
    resolveEmbedVectorDataPrompt,
    saveNamePrompt,
    saveNameInput,
    setSaveNameInput,
    submitSaveNamePrompt,
    cancelSaveNamePrompt,
    remoteSignInPrompt,
    settleRemoteSignInPrompt,
    handleOpenFromFile,
    handleDroppedProject,
    handleNativeProjectOpen,
    handleImportQgisProject,
    handleImportArcgisProject,
    handleOpenFromUrl,
    openProjectFromShareUrl,
    handleOpenRecent,
    buildCurrentProject,
    buildEmbeddedProject,
    handleSave,
    handleSaveAs,
    handleExportHtml,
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

/**
 * The handlers and state returned by {@link useProjectFileActions}. Exported so
 * a single hoisted instance can be shared as a prop across the toolbar and the
 * Browser panel (two instances don't coordinate their in-flight open aborts).
 */
export type ProjectFileActions = ReturnType<typeof useProjectFileActions>;

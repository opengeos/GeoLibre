import {
  DEFAULT_PROJECT_NAME,
  detachProjectCopy,
  estimateGeoArrowSerializedGeoJsonBytes,
  materializeLayerGeoJson,
  projectFromStore,
  redactProjectCredentials,
  resolveLayerGeoArrow,
  excludeHiddenFieldsFromProject,
  serializeProject,
  splitProjectCredentials,
  useAppStore,
  withoutHistory,
  type GeoLibreLayer,
  type GeoLibreProject,
} from "@geolibre/core";
import { getGeometryEditTargetLayerId } from "@geolibre/plugins/geo-editor-state";
import { materializeEmbeddableVectorLayers } from "@geolibre/plugins/maplibre-vector";
import {
  EMBEDDED_RASTER_KEY,
  embeddedRasterSize,
  encodedRasterLength,
  encodeProjectRaster,
  findEmbeddableRasters,
  limitEmbeddedProjectRasters,
} from "@geolibre/plugins/raster-layer-sync";
import type { FeatureCollection } from "geojson";
import { type FormEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { confirmDiscardAttributeDrafts } from "../lib/attribute-draft-guard";
import { extractProjectLocalPaths } from "../lib/local-archive-reauth";
import { flushActiveStylePreviews } from "../lib/style-preview-registry";
import {
  registerUnsavedProjectConfirmHandler,
  resolveUnsavedProjectChoice,
  type UnsavedProjectChoice,
} from "../lib/unsaved-project-prompt";
import {
  discardEditedWfsGeometry,
  embedEditedGeometry,
  hasEditedGeometry,
} from "../lib/edited-geometry-save";
import { getPluginManager } from "./usePlugins";
import { buildPortableLayers, buildSelfContainedLayers } from "../lib/self-contained-layers";
import { pluginManifestUrlsForIds } from "../lib/external-plugins";
import {
  browserSaveFallsBackToDownload,
  isHttpUrl,
  isTauri,
  openProjectFile,
  openProjectText,
  openRecentProjectFile,
  pickLocalDirectory,
  RecentProjectGoneError,
  saveProjectFile,
  saveProjectFileToPath,
  saveStartupProjectSnapshot,
  type OpenedProjectFile,
} from "../lib/tauri-io";
import { useDesktopSettingsStore } from "./useDesktopSettings";
import { ensureProjectFileName, suggestedProjectName } from "../lib/file-names";
import {
  applyExternalCopyReferences,
  listWritableLayerCandidates,
  saveGeojsonCopiesToDirectory,
  saveLayerEditsBatch,
} from "../lib/batch-layer-save";
import { fileBaseName } from "../lib/file-io/paths";
import { isExportDataAllowed, isExportableGeojsonLayer } from "../lib/geojson-zip-export";
import { dismissNotification, notify } from "../lib/notify";
import { notifyUnsavedLocalRasters, notifyUnsharedLocalRasters } from "../lib/local-raster-notices";
import {
  attachProjectRasters,
  type EncodedRaster,
  projectRasterLayersForSave,
} from "../lib/project-raster-save";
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
import {
  clearPersistedProcessingOutputFlags,
  snapshotPersistedProcessingOutputs,
} from "../lib/processing-output";
import { explicitSaveProjectKeys, recordExplicitProjectSave } from "../lib/project-history-session";
import { getCurrentWindowLabel } from "../lib/project-window";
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
import { resolveProjectXyzLayers } from "../lib/xyz-url";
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
  projectCredentialsStoredLocally,
  rememberProjectCredentials,
  rollbackProjectCredentials,
} from "../lib/project-credentials";
import { credentialStorageLocation } from "../lib/credential-store";
import { isReloadableLocalFileLayer } from "./project-file-actions/import-helpers";
import {
  LARGE_EMBED_WARNING_BYTES,
  type ArcgisMapPrompt,
  type CredentialStripPrompt,
  type DroppedProjectPrompt,
  type EmbedVectorDataPrompt,
  type EmbedVectorDataPromptChoice,
  type LayerStyleImportResult,
  type RemoteSharedProjectTarget,
  type RemoteSignInPrompt,
  type SaveCredentials,
  type SaveNamePrompt,
} from "./project-file-actions/types";
import { useExternalProjectImports } from "./project-file-actions/useExternalProjectImports";
import { useProjectExports } from "./project-file-actions/useProjectExports";

export {
  LARGE_EMBED_WARNING_BYTES,
  type ArcgisMapPrompt,
  type CredentialStripPrompt,
  type DroppedProjectPrompt,
  type EmbedVectorDataPrompt,
  type EmbedVectorDataPromptChoice,
  type LayerStyleImportResult,
  type RemoteSharedProjectTarget,
  type RemoteSignInPrompt,
  type SaveNamePrompt,
};

function recordExplicitSaveForCurrentProject(
  savedPath: string | null,
  savedName: string,
  previousLocalPath: string | null,
  windowLabel: string | null,
  savedAt?: string,
): void {
  const keys = explicitSaveProjectKeys(savedPath, savedName, previousLocalPath, {
    desktop: isTauri(),
    windowLabel,
  });
  recordExplicitProjectSave(keys, savedAt);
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

  const [openProjectPromptOpen, setOpenProjectPromptOpen] = useState(false);
  const openProjectPromptRef = useRef<{
    promptGeneration: number;
    resolve: (proceed: boolean) => void;
  } | null>(null);
  const openProjectSavingRef = useRef(false);
  const saveProjectRef = useRef<() => Promise<boolean>>(async () => false);

  const [projectUrlDialogOpen, setProjectUrlDialogOpen] = useState(false);
  const [projectUrl, setProjectUrl] = useState("");
  const [projectUrlError, setProjectUrlError] = useState<string | null>(null);
  const [projectUrlLoading, setProjectUrlLoading] = useState(false);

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
  // Separate from projectUrlAbortRef so a gallery open and an Open-from-URL
  // submit can't abort each other's in-flight fetch.
  const shareUrlAbortRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      for (const ref of [projectUrlAbortRef, recentAbortRef, fileOpenAbortRef, shareUrlAbortRef]) {
        ref.current?.abort();
        ref.current = null;
      }
      if (openProjectPromptRef.current) {
        const pending = openProjectPromptRef.current;
        openProjectPromptRef.current = null;
        pending.resolve(false);
      }
    },
    [],
  );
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

    if (droppedProjectPrompt && droppedProjectPrompt.projectGeneration !== projectGeneration) {
      droppedProjectPromptRef.current = null;
      setDroppedProjectPrompt(null);
      setDroppedProjectSaving(false);
    }
    if (
      openProjectPromptRef.current &&
      openProjectPromptRef.current.promptGeneration !== projectGeneration
    ) {
      const pending = openProjectPromptRef.current;
      openProjectPromptRef.current = null;
      setOpenProjectPromptOpen(false);
      pending.resolve(false);
    }
  }, [
    credentialStripPrompt,
    droppedProjectPrompt,
    embedVectorDataPrompt,
    projectGeneration,
    remoteSignInPrompt,
    saveNamePrompt,
    settleCredentialStripPrompt,
    settleEmbedVectorDataPrompt,
    settleRemoteSignInPrompt,
    settleSaveNamePrompt,
  ]);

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

  const confirmUnsavedChangesBeforeOpen = useCallback(async (): Promise<boolean> => {
    const state = useAppStore.getState();
    if (!state.isDirty) return true;
    if (openProjectSavingRef.current) return false;
    if (openProjectPromptRef.current) {
      const previous = openProjectPromptRef.current;
      openProjectPromptRef.current = null;
      previous.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      openProjectPromptRef.current = {
        promptGeneration: state.projectGeneration,
        resolve,
      };
      setOpenProjectPromptOpen(true);
    });
  }, []);

  const resolveOpenProjectPrompt = useCallback(
    async (choice: UnsavedProjectChoice) => {
      if (openProjectSavingRef.current) return;
      const pending = openProjectPromptRef.current;
      openProjectPromptRef.current = null;
      setOpenProjectPromptOpen(false);
      if (!pending) return;

      if (choice === "save") {
        openProjectSavingRef.current = true;
      }
      let proceed = false;
      try {
        proceed = await resolveUnsavedProjectChoice({
          choice,
          promptGeneration: pending.promptGeneration,
          getGeneration: () => useAppStore.getState().projectGeneration,
          isDirty: () => useAppStore.getState().isDirty,
          saveProject: () => saveProjectRef.current(),
          onSaveError: (error) => {
            console.error("Failed to save project before opening another project", error);
            setActionError(
              error instanceof Error ? error.message : t("toolbar.error.couldNotSaveProject"),
            );
          },
        });
      } finally {
        if (choice === "save") {
          openProjectSavingRef.current = false;
        }
      }
      pending.resolve(proceed);
    },
    [t],
  );

  useEffect(
    () => registerUnsavedProjectConfirmHandler(confirmUnsavedChangesBeforeOpen),
    [confirmUnsavedChangesBeforeOpen],
  );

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
      const wasDirtyBeforeConfirm = useAppStore.getState().isDirty;
      if (!(await confirmUnsavedChangesBeforeOpen())) return;
      if (
        controller.signal.aborted ||
        useAppStore.getState().projectGeneration !== startGeneration
      ) {
        return;
      }
      let projectToLoad = project;
      let textToRemember = result.text;
      const savedPath = useAppStore.getState().projectPath;
      if (
        wasDirtyBeforeConfirm &&
        !useAppStore.getState().isDirty &&
        isTauri() &&
        result.path &&
        savedPath &&
        result.path.replace(/\\/g, "/") === savedPath.replace(/\\/g, "/")
      ) {
        // The user saved into the same file they are reopening; re-read it so
        // the newly written edits are not replaced by the pre-save snapshot.
        const fresh = await openRecentProjectFile(result.path, controller.signal);
        projectToLoad = await resolveProjectXyzLayers(fresh.project, controller.signal);
        textToRemember = fresh.text;
        if (
          controller.signal.aborted ||
          useAppStore.getState().projectGeneration !== startGeneration
        ) {
          return;
        }
      }
      // Asked after the awaits, so drafts made meanwhile are covered too.
      if (!confirmDiscardAttributeDrafts()) return;
      loadProject(projectToLoad, result.path, {
        rememberRecent: isTauri(),
      });
      rememberStartupProjectSnapshot(result.path, textToRemember);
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

  /**
   * Open a project supplied by browser or native drag-and-drop, or one that
   * `openRecentProjectFile` already opened for an OS "open with" (it hands
   * over its migrated project, so the text is not parsed a second time).
   * Dropped text goes through the same migration and local-reference
   * handling as the file openers.
   */
  const handleDroppedProject = async (
    text: string,
    path: string | null,
    opened?: GeoLibreProject,
  ): Promise<boolean> => {
    try {
      const project = opened ?? (await openProjectText(text, path)).project;
      const candidate = {
        project,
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
      return await handleDroppedProject(result.text, result.path, result.project);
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
        const saved = await saveProject();
        if (!saved || useAppStore.getState().isDirty) {
          if (droppedProjectPromptRef.current === candidate) {
            droppedProjectPromptRef.current = null;
          }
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

  const externalProjectImports = useExternalProjectImports({
    mapControllerRef,
    loadProject,
    setActionError,
    projectGeneration,
    confirmUnsavedChanges: confirmUnsavedChangesBeforeOpen,
  });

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
    const startGeneration = useAppStore.getState().projectGeneration;

    setProjectUrlLoading(true);
    setProjectUrlError(null);

    try {
      const result = await openRecentProjectFile(normalizedUrl, controller.signal);
      const project = await resolveProjectXyzLayers(result.project, controller.signal);
      if (
        controller.signal.aborted ||
        useAppStore.getState().projectGeneration !== startGeneration
      ) {
        return;
      }
      if (!(await confirmUnsavedChangesBeforeOpen())) return;
      if (
        controller.signal.aborted ||
        useAppStore.getState().projectGeneration !== startGeneration ||
        !confirmDiscardAttributeDrafts()
      ) {
        return;
      }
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
      /**
       * Skips the unsaved-changes prompt when the caller has already asked
       * (e.g. the New Project dialog's own Save / Do not save gate).
       */
      skipUnsavedPrompt?: boolean;
    } = {},
  ): Promise<boolean> => {
    const normalizedUrl = normalizeProjectUrl(url);
    if (!normalizedUrl) {
      throw new Error(t("toolbar.error.invalidProjectUrl"));
    }

    shareUrlAbortRef.current?.abort();
    const controller = new AbortController();
    shareUrlAbortRef.current = controller;
    const startGeneration = useAppStore.getState().projectGeneration;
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

      if (
        controller.signal.aborted ||
        useAppStore.getState().projectGeneration !== startGeneration
      ) {
        return false;
      }
      if (
        options.oauthSessionRevision !== undefined &&
        options.oauthSessionRevision !== useShareOAuthStore.getState().sessionRevision
      )
        return false;
      if (!options.skipUnsavedPrompt && !(await confirmUnsavedChangesBeforeOpen())) return false;
      if (
        controller.signal.aborted ||
        useAppStore.getState().projectGeneration !== startGeneration ||
        (options.oauthSessionRevision !== undefined &&
          options.oauthSessionRevision !== useShareOAuthStore.getState().sessionRevision) ||
        !confirmDiscardAttributeDrafts()
      ) {
        return false;
      }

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
    const startGeneration = useAppStore.getState().projectGeneration;
    let result: OpenedProjectFile | null;
    try {
      result = await openProjectFile();
    } catch (error) {
      if (signal.aborted) return null;
      console.error("Failed to open recent project", error);
      return error instanceof Error ? error.message : t("toolbar.error.couldNotOpenRecentProject");
    }
    if (!result || signal.aborted || useAppStore.getState().projectGeneration !== startGeneration) {
      return null;
    }
    try {
      const project = await resolveProjectXyzLayers(result.project, signal);
      if (signal.aborted || useAppStore.getState().projectGeneration !== startGeneration) {
        return null;
      }
      if (!(await confirmUnsavedChangesBeforeOpen())) return null;
      if (
        signal.aborted ||
        useAppStore.getState().projectGeneration !== startGeneration ||
        !confirmDiscardAttributeDrafts()
      ) {
        return null;
      }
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
    const startGeneration = useAppStore.getState().projectGeneration;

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
      if (
        controller.signal.aborted ||
        useAppStore.getState().projectGeneration !== startGeneration
      ) {
        return null;
      }
      const wasDirtyBeforeConfirm = useAppStore.getState().isDirty;
      if (!(await confirmUnsavedChangesBeforeOpen())) return null;
      if (
        controller.signal.aborted ||
        useAppStore.getState().projectGeneration !== startGeneration
      ) {
        return null;
      }
      let projectToLoad = project;
      let textToRemember = result.text;
      let fromStoredCopy = result.fromStoredCopy;
      const savedPath = useAppStore.getState().projectPath;
      if (
        wasDirtyBeforeConfirm &&
        !useAppStore.getState().isDirty &&
        result.path &&
        savedPath &&
        result.path.replace(/\\/g, "/") === savedPath.replace(/\\/g, "/")
      ) {
        const fresh = await openRecentProjectFile(result.path, controller.signal);
        projectToLoad = await resolveProjectXyzLayers(fresh.project, controller.signal);
        textToRemember = fresh.text;
        fromStoredCopy = fresh.fromStoredCopy;
        if (
          controller.signal.aborted ||
          useAppStore.getState().projectGeneration !== startGeneration
        ) {
          return null;
        }
      }
      if (!confirmDiscardAttributeDrafts()) return null;
      loadProject(projectToLoad, result.path);
      if (fromStoredCopy) {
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
      rememberStartupProjectSnapshot(result.path, textToRemember);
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
    flushActiveStylePreviews();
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
      basemapLabelLanguage: state.basemapLabelLanguage,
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
      overviewMap: state.overviewMap,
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
    rasters: { count: number; bytes: number },
  ) =>
    new Promise<EmbedVectorDataPromptChoice>((resolve) => {
      setEmbedVectorDataPrompt({
        count,
        hasGeometryEdits,
        writableEditedCount: editedCounts.writableEditedCount,
        exportableEditedCount: editedCounts.exportableEditedCount,
        editedExportableLayerIds: editedCounts.editedExportableLayerIds,
        bytes,
        rasterCount: rasters.count,
        rasterBytes: rasters.bytes,
        desktop,
        allowFileReferences: canSaveVectorFileReferences(desktop, IS_MAS_BUILD),
        allowExportData: isExportDataAllowed(),
        projectGeneration: promptProjectGeneration,
        resolve,
      });
    });

  const resolveEmbedVectorDataPrompt = (choice: EmbedVectorDataPromptChoice) =>
    settleEmbedVectorDataPrompt(embedVectorDataPrompt, choice);

  // Builds the embed-mode layers (see buildPortableLayers). Used by the save
  // dialog's Embed choice, which passes the map it already materialized.
  const buildEmbeddedLayers = buildPortableLayers;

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

  // Decides how a save serializes local vector layers and local GeoTIFFs. One
  // answer covers both. GeoTIFFs are embedded or left out: on the web any the
  // app can read, on desktop only those the opened project already embedded.
  //
  // For vector layers: on the web they can only
  // be embedded (no filesystem path), so the prompt offers Embed or Save
  // without data. On desktop they can also be saved as file references that
  // reload from disk on reopen, so the prompt offers Embed or Save file
  // references. The Mac App Store build is the exception: its sandbox drops
  // access to user-selected files once the process exits, so references cannot
  // reload and Embed is the only durable mode (see the guard below). Returns
  // the layers override to serialize (plus an optional `onProjectSaved` commit
  // callback that runs only after the project file write succeeds), an empty
  // result to use the live layers as-is, or "cancel" to abort the save.
  const resolveVectorLayersForSave = async (
    rasters: Awaited<ReturnType<typeof findEmbeddableRasters>>,
  ): Promise<
    | {
        layers?: GeoLibreLayer[];
        onProjectSaved?: () => void;
        /** Whether the user chose to leave local GeoTIFFs out of the file. */
        withoutRasters?: boolean;
      }
    | "cancel"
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
    const attachedRasters = limitEmbeddedProjectRasters(state.layers).filter(
      (layer) => embeddedRasterSize(layer) > 0,
    );
    const rasterLayerIds = [...attachedRasters.map((layer) => layer.id), ...rasters.keys()];
    const count = embeddable.size + localFileLayers.length;
    if (count === 0 && rasterLayerIds.length === 0) return {};
    const rasterBytes = [
      ...attachedRasters.map(embeddedRasterSize),
      ...[...rasters.values()].map(({ blob }) => blob.size),
    ].reduce((total, bytes) => total + encodedRasterLength(bytes), 0);
    // The sandbox guard below is about vector file references, so it does not
    // apply to a project that only has rasters to ask about.
    const mustEmbed = IS_MAS_BUILD && count > 0;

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
      rasterBytes,
      rasterLayerIds,
    });
    // A remembered choice the durability guard below would have to override is
    // not reusable: silently upgrading it to Embed would skip the prompt, and
    // with it both the large-data warning and the acknowledged-size bookkeeping
    // that a silent reuse deliberately leaves alone.
    const rememberedVectorChoice =
      reusableChoice !== undefined &&
      durableVectorDataChoice(reusableChoice, mustEmbed) !== reusableChoice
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
        { count: rasterLayerIds.length, bytes: rasterBytes },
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
      return { layers: layersWithSavedSources(useAppStore.getState().layers, embeddable) };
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
    const choice = durableVectorDataChoice(requestedChoice, mustEmbed);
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
        acknowledgedRasterBytes:
          rememberedVectorChoice === undefined && choice === "embed"
            ? rasterBytes
            : remembered.acknowledgedRasterBytes,
        discardedRasterLayerIds:
          rememberedVectorChoice === undefined && choice === "noembed"
            ? rasterLayerIds
            : remembered.discardedRasterLayerIds,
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
      return { ...(changed ? { layers } : {}), withoutRasters: true };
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
    return { ...(changed ? { layers } : {}), withoutRasters: true };
  };

  // The layers of a project whose local sources are on disk and current:
  // edited features are embedded (their source no longer matches), local
  // files become references, and control-managed layers without a path embed
  // their features. Shared by Save after "write edits to the source files"
  // and by the portable snapshot, which copies the referenced files itself.
  const layersWithSavedSources = (
    layers: GeoLibreLayer[],
    embeddable: Map<string, FeatureCollection>,
  ): GeoLibreLayer[] =>
    layers.map((layer) => {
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

  // Settles the data questions of a save: which local GeoTIFFs can be embedded,
  // then the one prompt for them and the local vector layers.
  const resolveLayersForSave = async () => {
    const { layers, projectGeneration } = useAppStore.getState();
    const rasters = isTauri() ? new Map<string, never>() : await findEmbeddableRasters(layers);
    if (useAppStore.getState().projectGeneration !== projectGeneration) return "cancel";
    const resolved = await resolveVectorLayersForSave(rasters);
    if (resolved === "cancel") return "cancel";
    return { ...resolved, rasters: resolved.withoutRasters ? null : rasters };
  };

  // Builds the current project with all local vector data embedded, for sharing.
  // A shared project is opened on another machine (or in the browser) where the
  // original files do not exist, so it must be self-contained — never file
  // references. Used by the Share dialog.
  const buildEmbeddedProject = async (nameOverride?: string) => {
    // Shared with the scripting API's `toLightweightHtml`, so a Python export
    // carries the same layers as the Project menu's.
    const layers = await buildSelfContainedLayers(useAppStore.getState().layers);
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
      const windowLabelPromise = isTauri() ? getCurrentWindowLabel() : Promise.resolve(null);
      const updated = await updateSharedProjectContent({
        token,
        projectId: remoteProject.id,
        content: contentToSave,
        expectedVersion: remoteProject.versionCount,
        baseUrl: remoteProject.baseUrl,
      });
      const windowLabel = await windowLabelPromise;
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
        const activeState = useAppStore.getState();
        recordExplicitSaveForCurrentProject(
          activeState.projectPath,
          project.name,
          activeState.projectPath,
          windowLabel,
        );
        markSaved();
        clearPersistedProcessingOutputFlags({
          expectedDataByLayerId: snapshotPersistedProcessingOutputs(project.layers),
        });
      }
      setRemoteSaveWarning(updated.warning ? updatedRemoteProject : null);
      // The shared copy cannot carry local raster data either.
      notifyUnsharedLocalRasters(project.layers);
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

      const windowLabel = isTauri() ? await getCurrentWindowLabel() : null;
      let liveContent: string | null = null;
      try {
        liveContent = serializeProject(
          excludeHiddenFieldsFromProject(buildCurrentProject().project),
        );
      } catch (error) {
        console.error("Failed to compare the saved shared project", error);
      }
      if (startContent && liveContent && sharedProjectContentMatches(startContent, liveContent)) {
        const activeState = useAppStore.getState();
        recordExplicitSaveForCurrentProject(
          activeState.projectPath,
          activeState.projectName,
          activeState.projectPath,
          windowLabel,
        );
        markSaved();
        clearPersistedProcessingOutputFlags({
          expectedDataByLayerId: snapshotPersistedProcessingOutputs(builtLayers),
        });
      }
      notifyUnsharedLocalRasters(builtLayers);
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
      writtenSecrets: null,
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
        !(await rollbackProjectCredentials(credentials.rollback, credentials.writtenSecrets ?? {}))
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
    // Capture when this saved revision was read from the store so concurrent
    // edits made during a slow disk write remain newer than the saved cutoff.
    const saveCapturedAt = new Date().toISOString();
    const layersBeforeRasterRead = useAppStore.getState().layers;
    const rasters = new Map<string, EncodedRaster>();
    for (const [id, { bytesUrl, blob }] of layersForSave.rasters ?? []) {
      try {
        rasters.set(id, { bytesUrl, encoded: await encodeProjectRaster(blob) });
      } catch (error) {
        console.warn("[GeoLibre] Could not embed a local raster layer.", error);
      }
    }
    if (useAppStore.getState().projectGeneration !== saveProjectGeneration) return false;
    const windowLabelPromise = isTauri() ? getCurrentWindowLabel() : Promise.resolve(null);
    const {
      project: snapshot,
      defaultProjectName,
      projectPath,
    } = buildCurrentProject(undefined, layersForSave.layers);
    const project = {
      ...snapshot,
      layers: projectRasterLayersForSave(
        snapshot.layers,
        useAppStore.getState().layers,
        rasters,
        layersForSave.withoutRasters,
      ),
    };
    // Move geocoding keys and uniquely named secret environment variables to
    // local credential storage (OS keychain on Tauri, localStorage on the web).
    // Ambiguous rows and failed writes fall through to the keep/strip prompt
    // below, so the user neither writes plaintext silently nor loses the value.
    let projectForSave = project;
    if (projectCredentialsStoredLocally()) {
      const split = splitProjectCredentials(project);
      const rollback = projectCredentialRollback(split.secrets);
      if (Object.keys(rollback).length > 0) {
        credentials.rollback = rollback;
        credentials.writtenSecrets = split.secrets;
      }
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
      const rawRememberedChoice = reusableCredentialChoice(remembered, {
        fingerprints: redacted.redactedFingerprints,
        hasUnfingerprintable: redacted.hasUnfingerprintableCredential,
      });
      // In browser session-only mode, never silently reuse an earlier "keep"
      // decision (e.g. one made before switching modes); require fresh consent.
      const rememberedCredentialChoice =
        credentialStorageLocation() === "session" && rawRememberedChoice === "keep"
          ? undefined
          : rawRememberedChoice;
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

    // Track whether any project-mutating edit lands while prompts or disk writes
    // are in flight, so we never clear `isDirty` over unsaved concurrent edits.
    let mutatedDuringWrite = useAppStore.getState().layers !== layersBeforeRasterRead;
    const unsubscribeWriteWatch = useAppStore.subscribe((next, prev) => {
      if (
        next.layers !== prev.layers ||
        next.layerGroups !== prev.layerGroups ||
        next.projectName !== prev.projectName ||
        next.preferences !== prev.preferences ||
        next.basemapStyleUrl !== prev.basemapStyleUrl ||
        next.legend !== prev.legend ||
        next.printLayout !== prev.printLayout ||
        next.projectPlugins !== prev.projectPlugins
      ) {
        mutatedDuringWrite = true;
      }
    });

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
    let path: string | null = null;
    try {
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
      try {
        path =
          !options?.saveAs && existingLocalPath
            ? await saveProjectFileToPath(contentToSave, existingLocalPath, saveName, {
                localPaths: extractProjectLocalPaths(projectToEgress.layers),
              })
            : await saveProjectFile(
                contentToSave,
                promptForName ? saveName : (existingLocalPath ?? saveName),
                { localPaths: extractProjectLocalPaths(projectToEgress.layers) },
              );
      } catch (error) {
        console.error("Failed to save project", error);
        setActionError(
          error instanceof Error ? error.message : t("toolbar.error.couldNotSaveProject"),
        );
        return false;
      }
    } finally {
      unsubscribeWriteWatch();
    }
    if (!path) return false;
    credentials.written = true;
    const windowLabel = await windowLabelPromise;
    // A native picker can remain open while another project arrives through an
    // external action. The old project may have been written successfully, but
    // never attach its path or saved state to the replacement project.
    if (useAppStore.getState().projectGeneration !== saveProjectGeneration) return false;
    layersForSave.onProjectSaved?.();
    if (rasters.size > 0) {
      // Later saves and history read the live layers. Carry the attachment
      // forward only after the write succeeds and only for what was saved.
      const saved = new Map(
        project.layers.flatMap((layer) => {
          const raster = rasters.get(layer.id);
          return raster && layer.metadata[EMBEDDED_RASTER_KEY] === raster.encoded
            ? [[layer.id, raster] as const]
            : [];
        }),
      );
      withoutHistory(() => {
        useAppStore.setState(({ layers }) => ({
          layers: attachProjectRasters(layers, layers, saved),
        }));
      });
    }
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
    recordExplicitSaveForCurrentProject(
      path,
      project.name,
      existingLocalPath,
      windowLabel,
      mutatedDuringWrite ? saveCapturedAt : new Date().toISOString(),
    );
    if (!mutatedDuringWrite) {
      markSaved();
    }
    clearPersistedProcessingOutputFlags({
      expectedDataByLayerId: snapshotPersistedProcessingOutputs(projectToEgress.layers),
    });
    notifyUnsavedLocalRasters(project.layers, !isTauri() && !layersForSave.withoutRasters);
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
  useLayoutEffect(() => {
    saveProjectRef.current = handleSave;
  });
  const handleSaveAs = () => saveProject({ saveAs: true });
  // The desktop window's title-bar X asks before dropping unsaved work.
  const windowCloseGuard = useWindowCloseGuard(handleSave);

  const projectExports = useProjectExports({
    mapControllerRef,
    projectGeneration,
    isSavingRef,
    isBatchSavingLayersRef,
    runSerializedLayerWrite,
    askSaveName,
    buildEmbeddedProject,
    buildProjectForSnapshot: async () => {
      const { layers, projectGeneration: snapshotGeneration } = useAppStore.getState();
      const embeddable = await materializeEmbeddableVectorLayers(layers);
      if (useAppStore.getState().projectGeneration !== snapshotGeneration) return null;
      const built = buildCurrentProject(
        undefined,
        layersWithSavedSources(useAppStore.getState().layers, embeddable),
      );
      const redacted = redactProjectCredentials(excludeHiddenFieldsFromProject(built.project));
      return {
        project: redacted.project,
        defaultProjectName: built.defaultProjectName,
        redactedCredentials: redacted.redactedCount,
      };
    },
    setActionError,
  });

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
    openProjectPromptOpen,
    resolveOpenProjectPrompt,
    ...windowCloseGuard,
    ...externalProjectImports,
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
    handleOpenFromUrl,
    openProjectFromShareUrl,
    handleOpenRecent,
    buildCurrentProject,
    buildEmbeddedProject,
    handleSave,
    handleSaveAs,
    ...projectExports,
  };
}

/**
 * The handlers and state returned by {@link useProjectFileActions}. Exported so
 * a single hoisted instance can be shared as a prop across the toolbar and the
 * Browser panel (two instances don't coordinate their in-flight open aborts).
 */
export type ProjectFileActions = ReturnType<typeof useProjectFileActions>;

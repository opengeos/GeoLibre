import {
  createProjectLayerSerializationCache,
  parseProject,
  registerProjectRestoreHistory,
  serializeProjectWithLayerCache,
  serializeProjectWithLayerCacheAsync,
  useAppStore,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import i18next from "i18next";
import { confirmDiscardAttributeDrafts } from "../lib/attribute-draft-guard";
import {
  createAutosaveFailureNotice,
  createAutosaveStatusTracker,
  type AutosaveOutcome,
} from "../lib/autosave-status";
import { buildProjectSnapshot } from "../lib/build-project-snapshot";
import { isEmbedded } from "./embedHost";
import { isTauri } from "../lib/is-tauri";
import { isMapOnly } from "../lib/layout-params";
import { getCurrentWindowLabel } from "../lib/project-window";
import { projectChanged } from "../lib/project-broadcast-changed";
import {
  deleteProjectSnapshot,
  listProjectSnapshots,
  probeProjectHistoryStorage,
  recordProjectSnapshot,
  type ProjectHistorySnapshot,
} from "../lib/project-history-store";
import {
  acknowledgeCrashedDesktopSessions,
  announceLiveProjectSession,
  beginProjectSession,
  findCrashedDesktopSessions,
  formatProjectHistoryKey,
  liveProjectSessionTabs,
  markProjectSession,
  projectPathFromHistoryKey,
  readLastExplicitProjectSave,
  readLastExplicitProjectSaves,
  readProjectSessionState,
  readStoredProjectSessions,
  SESSION_HEARTBEAT_MS,
  type ProjectSessionMetadata,
} from "../lib/project-history-session";
import {
  isCrashRecoverySuppressed,
  resolveDesktopProjectRecovery,
  resolveWebProjectRecovery,
  type ProjectRecoveryState,
} from "../lib/project-recovery";
import { applySnapshotLayerRestore } from "../lib/snapshot-layer-restore";
import { restoreLibraryLayer } from "../lib/restore-library-layer";
import { createAppAPI } from "./usePlugins";
import { notify } from "../lib/notify";

const AUTOSAVE_DELAY_MS = 3_000;

export interface UseProjectHistoryOptions {
  /** Suppress crash-recovery prompts (e.g. read-only viewer chrome). */
  suppressRecoveryPrompt?: boolean;
  /** True once startup project restore has settled (defaults to true). */
  startupProjectSettled?: boolean;
}

async function getOtherLiveWindowLabels(currentLabel: string | null): Promise<Set<string> | null> {
  if (!isTauri()) return null;
  try {
    const { getAllWindows } = await import("@tauri-apps/api/window");
    const windows = await getAllWindows();
    const labels = new Set<string>();
    for (const win of windows) {
      if (win.label && win.label !== currentLabel) labels.add(win.label);
    }
    return labels;
  } catch {
    return null;
  }
}

export function useProjectHistory(
  mapControllerRef: RefObject<MapEngine | null>,
  options?: UseProjectHistoryOptions,
) {
  const { t } = useTranslation();
  const [snapshots, setSnapshots] = useState<ProjectHistorySnapshot[]>([]);
  const [recovery, setRecovery] = useState<ProjectRecoveryState | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  // True while autosave is skipping snapshots because the project is too large
  // to keep, so the UI can say so instead of crash recovery going silently
  // stale (GeoLibre#2858).
  const [autosavePaused, setAutosavePaused] = useState(false);
  // True when the runtime refuses IndexedDB (some private windows, blocked site
  // data), so autosave can never keep a snapshot. Distinct from the size pause:
  // nothing the user does to the project will bring it back (GeoLibre#2860).
  const [autosaveUnavailable, setAutosaveUnavailable] = useState(false);

  const startupSettled = options?.startupProjectSettled ?? true;
  const mapOnly =
    typeof window !== "undefined" && isMapOnly(new URLSearchParams(window.location.search));
  const crashRecoveryEnabled = !isCrashRecoverySuppressed({
    embedded: isEmbedded(),
    viewer: options?.suppressRecoveryPrompt,
    mapOnly,
  });

  const windowLabelRef = useRef<string | null>(null);
  const sessionStartedRef = useRef(false);
  // Crashed desktop session ids kept in storage until the user answers the
  // recovery prompt (Restore, Discard, or Close), so another crash before they
  // respond still offers the snapshot on next launch.
  const pendingCrashedSessionIdsRef = useRef<string[]>([]);
  const acknowledgePendingCrashedSessions = useCallback(() => {
    if (pendingCrashedSessionIdsRef.current.length === 0) return;
    acknowledgeCrashedDesktopSessions(pendingCrashedSessionIdsRef.current, {
      preserveCurrentTab: true,
    });
    pendingCrashedSessionIdsRef.current = [];
  }, []);
  const desktopMetaRef = useRef<{
    dirtySince: string | null;
    lastSnapshotId: string | null;
    autosavePaused: boolean;
    autosaveUnavailable: boolean;
    autosaveFailed: boolean;
  }>({
    dirtySince: null,
    lastSnapshotId: null,
    autosavePaused: false,
    autosaveUnavailable: false,
    autosaveFailed: false,
  });

  const resolveWindowLabel = useCallback(async (): Promise<string | null> => {
    if (!isTauri()) return null;
    if (windowLabelRef.current !== null) return windowLabelRef.current;
    const label = await getCurrentWindowLabel();
    if (label !== null) windowLabelRef.current = label;
    return label;
  }, []);

  const currentProjectKeyPromise = useCallback(async (): Promise<string> => {
    const { projectPath, projectName } = useAppStore.getState();
    if (projectPath) return formatProjectHistoryKey(projectPath, projectName);
    const label = await resolveWindowLabel();
    const secondaryScope = label && label !== "main" ? label : null;
    return formatProjectHistoryKey(null, projectName, secondaryScope);
  }, [resolveWindowLabel]);

  const buildDesktopSessionMetadata = useCallback(
    (windowLabel: string | null): ProjectSessionMetadata => {
      const { projectPath, projectName, isDirty } = useAppStore.getState();
      const secondaryScope = windowLabel && windowLabel !== "main" ? windowLabel : null;
      const projectKey = formatProjectHistoryKey(projectPath, projectName, secondaryScope);
      const meta = desktopMetaRef.current;
      return {
        runtime: "desktop",
        ...(windowLabel ? { windowLabel } : {}),
        projectKey,
        projectName,
        projectPath,
        isDirty,
        dirtySince: isDirty ? meta.dirtySince : null,
        lastSnapshotId: isDirty ? meta.lastSnapshotId : null,
        autosavePaused: isDirty ? meta.autosavePaused : false,
        autosaveUnavailable: meta.autosaveUnavailable,
        autosaveFailed: isDirty ? meta.autosaveFailed : false,
        lastExplicitSaveAt: readLastExplicitProjectSave(projectKey),
      };
    },
    [],
  );

  const syncDesktopSession = useCallback(() => {
    if (!isTauri() || !crashRecoveryEnabled || !sessionStartedRef.current) return;
    markProjectSession("open", buildDesktopSessionMetadata(windowLabelRef.current));
  }, [buildDesktopSessionMetadata, crashRecoveryEnabled]);

  useEffect(() => {
    void resolveWindowLabel();
  }, [resolveWindowLabel]);

  useEffect(() => {
    let cancelled = false;
    void probeProjectHistoryStorage().then((ok) => {
      if (cancelled) return;
      setAutosaveUnavailable(!ok);
      desktopMetaRef.current.autosaveUnavailable = !ok;
      syncDesktopSession();
    });
    return () => {
      cancelled = true;
    };
  }, [syncDesktopSession]);

  const timerRef = useRef<number | null>(null);
  // Each layer's serialized text, reused while the store keeps the same layer
  // record. Without it a camera move re-stringified every embedded GeoJSON
  // layer on the main thread (GeoLibre#2633).
  const layerCacheRef = useRef(createProjectLayerSerializationCache());
  const refresh = useCallback(async () => {
    try {
      setSnapshots(await listProjectSnapshots(await currentProjectKeyPromise()));
    } catch (error) {
      console.error("Could not load project history.", error);
      notify.warning(i18next.t("notifications.projectHistoryLoadFailed"), {
        dedupeKey: "project-history-load",
      });
    }
  }, [currentProjectKeyPromise]);

  // Startup crash-recovery evaluation and session lifecycle (liveness, heartbeat,
  // clean-exit marking). Waits until any startup project restore has settled so
  // desktop recovery knows the active project key and cannot race startup load.
  useEffect(() => {
    if (!startupSettled) return;
    const desktop = isTauri();
    let cancelled = false;
    sessionStartedRef.current = false;
    // Installed before anything awaits, so a sibling tab/window probing at the
    // same moment gets an answer from this one.
    const stopAnnouncing = crashRecoveryEnabled ? announceLiveProjectSession() : null;

    void (async () => {
      const windowLabel = desktop ? await resolveWindowLabel() : null;
      const otherLiveWindowLabels =
        desktop && crashRecoveryEnabled ? await getOtherLiveWindowLabels(windowLabel) : null;
      // On desktop, `getAllWindows()` gives the exact set of live sibling
      // windows without waiting for the BroadcastChannel reply window; fall
      // back to BroadcastChannel when `getAllWindows()` is unavailable or on web.
      const needsBroadcastProbe =
        crashRecoveryEnabled && (!desktop || otherLiveWindowLabels === null);
      const liveTabsPromise = needsBroadcastProbe
        ? liveProjectSessionTabs().catch(() => new Set<string>())
        : Promise.resolve(new Set<string>());

      let entries: ProjectHistorySnapshot[] = [];
      let storageLoadFailed = false;
      let projectKey = "";
      try {
        const [loadedEntries, resolvedKey] = await Promise.all([
          listProjectSnapshots().catch((error) => {
            console.error("Could not initialize project recovery.", error);
            storageLoadFailed = true;
            return [] as ProjectHistorySnapshot[];
          }),
          currentProjectKeyPromise(),
        ]);
        entries = loadedEntries;
        projectKey = resolvedKey;
      } catch (error) {
        console.error("Could not initialize project recovery.", error);
        storageLoadFailed = true;
      }

      const liveTabs = await liveTabsPromise;
      if (cancelled) return;

      if (!storageLoadFailed) {
        setSnapshots(entries.filter((entry) => entry.projectKey === projectKey));
      }

      if (crashRecoveryEnabled) {
        if (desktop) {
          const crashed = findCrashedDesktopSessions(
            readStoredProjectSessions(),
            otherLiveWindowLabels,
            liveTabs,
          );
          const resolved = resolveDesktopProjectRecovery({
            crashedSessions: crashed.map((item) => item.entry),
            snapshots: entries,
            lastExplicitSavesByProject: readLastExplicitProjectSaves(),
            currentProjectKey: projectKey || null,
            storageLoadFailed,
          });
          if (resolved) {
            pendingCrashedSessionIdsRef.current = crashed.map((item) => item.id);
            setRecovery(resolved);
          } else {
            acknowledgeCrashedDesktopSessions(crashed.map((item) => item.id));
            if (storageLoadFailed) {
              notify.warning(i18next.t("notifications.projectRecoveryUnavailable"), {
                dedupeKey: "project-history-load",
              });
            }
          }
          if (useAppStore.getState().isDirty && !desktopMetaRef.current.dirtySince) {
            desktopMetaRef.current.dirtySince = new Date().toISOString();
          }
          beginProjectSession(buildDesktopSessionMetadata(windowLabel));
          sessionStartedRef.current = true;
        } else {
          if (storageLoadFailed) {
            notify.warning(i18next.t("notifications.projectRecoveryUnavailable"), {
              dedupeKey: "project-history-load",
            });
          } else {
            const resolved = resolveWebProjectRecovery({
              sessionState: readProjectSessionState(liveTabs),
              snapshots: entries,
              lastExplicitSave: readLastExplicitProjectSave(),
              lastExplicitSavesByProject: readLastExplicitProjectSaves(),
            });
            if (resolved) setRecovery(resolved);
          }
          beginProjectSession({ runtime: "web" });
          sessionStartedRef.current = true;
        }
      } else if (storageLoadFailed) {
        notify.warning(i18next.t("notifications.projectHistoryLoadFailed"), {
          dedupeKey: "project-history-load",
        });
      }
    })();

    const markClean = () => markProjectSession("closed");
    // A tab or window open for hours stays distinguishable from one that died
    // by restamping its own entry while it lives; see SESSION_HEARTBEAT_MS.
    let heartbeat: number | null = null;
    if (crashRecoveryEnabled) {
      window.addEventListener("pagehide", markClean);
      heartbeat = window.setInterval(() => {
        if (!sessionStartedRef.current) return;
        if (desktop) {
          syncDesktopSession();
        } else {
          markProjectSession("open", { runtime: "web" });
        }
      }, SESSION_HEARTBEAT_MS);
    }

    return () => {
      cancelled = true;
      sessionStartedRef.current = false;
      if (crashRecoveryEnabled) window.removeEventListener("pagehide", markClean);
      if (heartbeat !== null) window.clearInterval(heartbeat);
      stopAnnouncing?.();
    };
  }, [
    buildDesktopSessionMetadata,
    crashRecoveryEnabled,
    currentProjectKeyPromise,
    resolveWindowLabel,
    startupSettled,
    syncDesktopSession,
  ]);

  // Autosave scheduler and live desktop session metadata tracking.
  useEffect(() => {
    const autosaveStatus = createAutosaveStatusTracker((paused) => {
      setAutosavePaused(paused);
      desktopMetaRef.current.autosavePaused = paused;
      syncDesktopSession();
    });
    const noticeAutosaveOutcome = createAutosaveFailureNotice(() =>
      notify.warning(i18next.t("notifications.autosaveFailed"), { dedupeKey: "autosave-failed" }),
    );
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      const generationChanged = state.projectGeneration !== previous.projectGeneration;
      const identityChanged =
        generationChanged ||
        state.projectPath !== previous.projectPath ||
        state.projectName !== previous.projectName;
      const dirtyChanged = state.isDirty !== previous.isDirty;

      if (generationChanged) {
        autosaveStatus.reset();
        desktopMetaRef.current.dirtySince = state.isDirty ? new Date().toISOString() : null;
        desktopMetaRef.current.lastSnapshotId = null;
        desktopMetaRef.current.autosavePaused = false;
        desktopMetaRef.current.autosaveFailed = false;
      } else if (!state.isDirty && previous.isDirty) {
        // A save (or opening/creating a project) leaves nothing unsaved to lose,
        // so the warning has nothing left to warn about. The next edit re-checks.
        autosaveStatus.reset();
        desktopMetaRef.current.dirtySince = null;
        desktopMetaRef.current.lastSnapshotId = null;
        desktopMetaRef.current.autosavePaused = false;
        desktopMetaRef.current.autosaveFailed = false;
      } else if (state.isDirty && !previous.isDirty) {
        desktopMetaRef.current.dirtySince = new Date().toISOString();
        desktopMetaRef.current.lastSnapshotId = null;
      }

      if (identityChanged || dirtyChanged) {
        syncDesktopSession();
      }

      if (
        !state.isDirty ||
        (!projectChanged(state, previous) && state.mapView === previous.mapView)
      ) {
        return;
      }
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        const attempt = autosaveStatus.begin();
        const attemptGeneration = useAppStore.getState().projectGeneration;
        // Dirtiness is read when the attempt ends: a tick scheduled before a
        // save still runs after it, and must not flag a project that now has
        // nothing unsaved.
        const settle = (outcome: AutosaveOutcome, snapshotId?: string) => {
          // A superseded attempt's late outcome says nothing about the
          // project now, the same rule the paused indicator follows.
          const currentState = useAppStore.getState();
          const isCurrentAttempt =
            autosaveStatus.isCurrent(attempt) &&
            currentState.projectGeneration === attemptGeneration;
          if (isCurrentAttempt) {
            noticeAutosaveOutcome(outcome);
            if (currentState.isDirty) {
              if (outcome === "added" || outcome === "duplicate") {
                if (snapshotId) desktopMetaRef.current.lastSnapshotId = snapshotId;
                desktopMetaRef.current.autosaveFailed = false;
              } else if (outcome === "failed") {
                desktopMetaRef.current.autosaveFailed = true;
              }
            }
          }
          autosaveStatus.settle(attempt, outcome, currentState.isDirty);
          if (isCurrentAttempt) syncDesktopSession();
        };
        // A project embedding a large vector layer serializes to more than V8's
        // 536,870,888-byte string cap and throws `RangeError: Invalid string
        // length`. Autosave is best-effort: a project too large to snapshot
        // must degrade to "no crash recovery", never to a crash.
        // Built and serialized in separate steps so the two failures are not
        // conflated: a snapshot that cannot be constructed is a genuine error,
        // while one too large to stringify is an expected limit.
        let snapshot: ReturnType<typeof buildProjectSnapshot>;
        // Read in the same synchronous turn as the snapshot build, so each
        // entry is the record `snapshot.layers` at the same index came from.
        const layerSources = useAppStore.getState().layers;
        try {
          snapshot = buildProjectSnapshot(mapControllerRef);
        } catch (error) {
          console.error("Could not autosave the project.", error);
          settle("failed");
          return;
        }
        // Serialized in slices that hand the main thread back between layers,
        // so a large project is not one long freeze. The key is read now: the
        // project may be switched while the slices run.
        // The timestamp is taken now too, so a slow serialization cannot file
        // an older edit as newer than a later autosave.
        const projectKeyPromise = currentProjectKeyPromise();
        const createdAt = new Date().toISOString();
        void Promise.all([
          serializeProjectWithLayerCacheAsync(snapshot, layerSources, layerCacheRef.current),
          projectKeyPromise,
        ]).then(
          ([content, projectKey]) =>
            recordProjectSnapshot(content, projectKey, createdAt).then(
              ({ result, snapshotId }) => settle(result, snapshotId),
              (error) => {
                console.error("Could not autosave the project.", error);
                settle("failed");
              },
            ),
          (error) => {
            // Only the string-length cap means "too large"; anything else is a
            // real serialization bug and must not be filed under a size problem,
            // or that class of failure becomes invisible in the wild.
            if (error instanceof RangeError) {
              console.warn(
                "Project autosave skipped: the project is too large to serialize.",
                error,
              );
              settle("unserializable");
            } else {
              console.error("Could not autosave the project.", error);
              settle("failed");
            }
          },
        );
      }, AUTOSAVE_DELAY_MS);
    });
    return () => {
      unsubscribe();
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, [currentProjectKeyPromise, mapControllerRef, syncDesktopSession]);

  const applySnapshotRestore = useCallback(
    (
      snapshot: ProjectHistorySnapshot,
      restoreOptions?: { useSnapshotProjectPath?: boolean; confirmDirtyWorkspace?: boolean },
    ) => {
      setRestoreError(null);
      if (restoreOptions?.confirmDirtyWorkspace && useAppStore.getState().isDirty) {
        const currentName = useAppStore.getState().projectName;
        if (
          typeof window !== "undefined" &&
          !window.confirm(t("projectHistory.recoveryReplaceDirtyConfirm", { name: currentName }))
        ) {
          return false;
        }
      }
      if (!confirmDiscardAttributeDrafts()) return false;
      try {
        const before = buildProjectSnapshot(mapControllerRef);
        const beforePath = useAppStore.getState().projectPath;
        const targetPath = restoreOptions?.useSnapshotProjectPath
          ? projectPathFromHistoryKey(snapshot.projectKey)
          : beforePath;
        const restored = parseProject(snapshot.content);
        useAppStore.getState().loadProject(restored, targetPath, {
          rememberRecent: false,
          presenting: false,
        });
        registerProjectRestoreHistory(before, beforePath, restored, targetPath);
        useAppStore.setState({ isDirty: true });
        acknowledgePendingCrashedSessions();
        setRecovery(null);
        void refresh();
        return true;
      } catch (error) {
        console.error("Could not restore the project snapshot.", error);
        setRestoreError(t("projectHistory.restoreError"));
        return false;
      }
    },
    [acknowledgePendingCrashedSessions, mapControllerRef, refresh, t],
  );

  const restore = useCallback(
    (snapshot: ProjectHistorySnapshot) => applySnapshotRestore(snapshot),
    [applySnapshotRestore],
  );

  const restoreRecovery = useCallback(
    (snapshot: ProjectHistorySnapshot) =>
      applySnapshotRestore(snapshot, {
        useSnapshotProjectPath: true,
        confirmDirtyWorkspace: true,
      }),
    [applySnapshotRestore],
  );

  /**
   * The current project serialized the way a snapshot is stored, so comparing
   * it with a snapshot (after both are parsed the same way, in the compare
   * worker) reports real edits rather than in-memory versus on-disk shape
   * differences. Reuses the autosave layer cache, so unchanged layers are not
   * re-serialized.
   */
  const currentProjectContent = useCallback((): string => {
    const layerSources = useAppStore.getState().layers;
    const snapshot = buildProjectSnapshot(mapControllerRef);
    return serializeProjectWithLayerCache(snapshot, layerSources, layerCacheRef.current);
  }, [mapControllerRef]);

  /**
   * Restore one layer from a snapshot as a single undoable step, leaving the
   * rest of the project untouched.
   */
  const restoreLayer = useCallback(
    (snapshot: ProjectHistorySnapshot, layerId: string) => {
      setRestoreError(null);
      try {
        const project = parseProject(snapshot.content);
        // A control-painted layer (or an adopted Add Vector Layer layer, which
        // the snapshot saved by URL without its features) only draws once its
        // plugin's restore pass runs, as a project load or a My Data re-add
        // does; the store write alone would list it and draw nothing.
        applySnapshotLayerRestore(project, layerId, (layer) => {
          void restoreLibraryLayer(layer, createAppAPI(mapControllerRef), {
            failureNotice: (name) => t("projectHistory.diff.restoreLayerRedrawError", { name }),
          });
        });
        return true;
      } catch (error) {
        console.error("Could not restore the layer from the snapshot.", error);
        setRestoreError(t("projectHistory.diff.restoreLayerError"));
        return false;
      }
    },
    [mapControllerRef, t],
  );

  const discardRecovery = useCallback(() => {
    const snapshotIdToDelete =
      recovery?.kind === "recoverable"
        ? recovery.snapshot.id
        : recovery?.kind === "unavailable"
          ? recovery.corruptSnapshotId
          : undefined;
    if (snapshotIdToDelete) {
      void deleteProjectSnapshot(snapshotIdToDelete)
        .then(refresh)
        .catch((error) => console.error("Could not discard the recovery snapshot.", error));
    }
    acknowledgePendingCrashedSessions();
    setRecovery(null);
  }, [acknowledgePendingCrashedSessions, recovery, refresh]);

  const dismissRecovery = useCallback(() => {
    acknowledgePendingCrashedSessions();
    setRecovery(null);
  }, [acknowledgePendingCrashedSessions]);
  const clearRestoreError = useCallback(() => setRestoreError(null), []);

  const recoverySnapshot = recovery?.kind === "recoverable" ? recovery.snapshot : null;

  return {
    autosavePaused,
    autosaveUnavailable,
    snapshots,
    recovery,
    recoverySnapshot,
    restoreError,
    refresh,
    restore,
    restoreRecovery,
    restoreLayer,
    currentProjectContent,
    discardRecovery,
    dismissRecovery,
    clearRestoreError,
  };
}

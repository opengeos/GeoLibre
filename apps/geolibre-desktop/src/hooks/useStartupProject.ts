import {
  createEmptyProject,
  hasImportedDocumentCopyReference,
  mapCrsPreferencePatch,
  useAppStore,
  type MapProjection,
  type MapViewState,
} from "@geolibre/core";
import { requestInitialMapCrsFrame } from "@geolibre/map";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { dataUrlParameters, serviceUrlParameter, stacUrlParameter } from "../lib/data-url";
import { isTauri } from "../lib/is-tauri";
import { notify } from "../lib/notify";
import { isViewerLayout } from "./useLayoutOptions";
import { projectUrlFromLocation } from "../lib/project-url";
import { planStartup, startupDefaultWorkspace, type StartupPlan } from "../lib/startup-project";
import { openRecentProjectFile, RecentProjectGoneError } from "../lib/tauri-io";
import { resolveProjectXyzLayers } from "../lib/xyz-url";
import { fetchStartupLayerData, startupLayerIds, withStartupLayers } from "../lib/startup-layers";
import { DEFAULT_STARTUP_SETTINGS, useDesktopSettingsStore } from "./useDesktopSettings";
import { loadRecentProjects } from "./useRecentProjectsPersistence";
import {
  consumeInlineProjectFragment,
  parseInlineProjectFragment,
} from "../lib/inline-project-fragment";
import { initialNativeProjectPath, isBlankNewWindowLaunch } from "../lib/native-project-open";
import { clearNewWindowQueryParam, isNewWindowQuery } from "../lib/project-window";
import { coordinateTargetFromSearch, type CoordinateTarget } from "../lib/coordinate-url";
import { mapCrsRequestFromSearch } from "../lib/map-crs-url";
import {
  initialNativeCoordinateTarget,
  finishNativeCoordinateStartup,
} from "../lib/native-coordinate-open";

/**
 * How long the shell stays unmounted waiting for a startup restore. The read and
 * the XYZ probes below have no deadline of their own, so without this a project
 * whose tile host black-holes the connection would leave the window blank with
 * no way to reach Settings and change the startup project. On expiry the shell
 * mounts over the default workspace and the restore is allowed to keep going --
 * that is the pre-restore-gate behavior, so the worst case is the projection
 * flash this hook exists to avoid, not a hang.
 */
const RESTORE_GATE_TIMEOUT_MS = 10_000;

/**
 * Whether the launch carried an explicit project payload, which takes precedence
 * over the device default. Without this guard, the startup read and a shared
 * project deep link could race, with whichever request happened to finish last
 * replacing the other. Ask the loaders' own parsers rather than naming query
 * keys here, so this guard can never disagree with them about what counts as an
 * explicit payload: `projectUrlFromLocation` covers every key in
 * `PROJECT_URL_PARAMS` plus a bare `?https://...` query, and `dataUrlParameters`
 * only claims a `?data=` that is an absolute http(s) URL -- a malformed one
 * leaves `useDataUrlLoader` a no-op, so yielding to it would strand the user on
 * an empty workspace.
 */
function hasExplicitLaunchPayload(): boolean {
  if (projectUrlFromLocation() !== null) return true;
  if (dataUrlParameters(window.location.search) !== null) return true;
  if (serviceUrlParameter(window.location.search) !== null) return true;
  // A read-only viewer ignores `?stac=` (see `useStacUrlLoader`), so it must not
  // keep the startup project from loading either.
  if (!isViewerLayout(window.location.search) && stacUrlParameter(window.location.search) !== null)
    return true;
  return false;
}

/**
 * This launch's startup plan, read from the live stores.
 *
 * Called from both the render-time gate and the effect below; `planStartup` is
 * the single decision, so the two cannot disagree about whether a restore is
 * happening. Every source it reads is synchronous and settled before the first
 * render (`useDesktopSettingsStore` hydrates from localStorage at store-creation
 * time), so both calls see the same answer.
 */
function currentStartupPlan(
  openedProjectPath: string | null = null,
  forceBlankWorkspace = false,
): StartupPlan {
  // `useRecentProjectsPersistence` hydrates the store from localStorage in its
  // own mount effect. Fall back to reading storage directly when that has not
  // happened yet, so "last project" mode does not silently no-op if this hook is
  // ever ordered above it in `App.tsx`.
  const settings = useDesktopSettingsStore.getState().desktopSettings.startup;
  if (forceBlankWorkspace && !openedProjectPath) {
    return { kind: "default", ...startupDefaultWorkspace(settings) };
  }
  const stored = useAppStore.getState().recentProjects;
  return planStartup({
    explicitPayload: hasExplicitLaunchPayload(),
    desktop: isTauri(),
    openedProjectPath,
    settings,
    recentProjects: stored.length > 0 ? stored : loadRecentProjects(),
  });
}

/** Seed the empty workspace's camera and projection without marking the project dirty. */
function applyDefaultWorkspace(
  workspace: Pick<MapViewState, "center" | "zoom"> & { projection: MapProjection },
): void {
  useAppStore.setState((state) => ({
    mapView: {
      ...state.mapView,
      center: [...workspace.center],
      zoom: workspace.zoom,
    },
    preferences: {
      ...state.preferences,
      map: { ...state.preferences.map, projection: workspace.projection },
    },
  }));
}

/**
 * Add the Startup setting's layers to the untitled workspace, if any are set.
 * Starting a new project that holds them, rather than adding each layer, gives
 * them the same restore passes an opened project's layers get (local files
 * re-read from disk, plugin-painted layers replayed) and leaves the workspace
 * clean.
 *
 * @returns The ids of the layers added, empty when none are set.
 */
function seedStartupLayers(): Set<string> {
  const state = useAppStore.getState();
  const project = withStartupLayers(
    createEmptyProject(state.projectName, {
      basemapStyleUrl: state.basemapStyleUrl,
      mapView: state.mapView,
    }),
  );
  if (project.layers.length === 0) return new Set();
  state.newProject({
    name: project.name,
    basemapStyleUrl: project.basemapStyleUrl,
    mapView: project.mapView,
    layers: project.layers,
    layerGroups: project.layerGroups,
  });
  return startupLayerIds(project);
}

/**
 * Draw the first map in the CRS the link names (`?crs=`), before the map exists
 * so the Web Mercator basemap never loads. Not dirtying, like the seed above; a
 * `?url=` project takes it in `useProjectUrlLoader`, on top of its own
 * preferences, and `useMapCrsUrl` backs out a code that does not resolve.
 */
function seedLinkedMapCrs(location: CoordinateTarget | null): void {
  const mapCrs = mapCrsRequestFromSearch(window.location.search)?.mapCrs;
  if (mapCrs == null || projectUrlFromLocation() !== null) return;
  useAppStore.setState((state) => ({
    preferences: {
      ...state.preferences,
      map: { ...state.preferences.map, ...mapCrsPreferencePatch(mapCrs) },
    },
  }));
  // Without a view of its own the default one may lie outside the CRS's area.
  if (!location) requestInitialMapCrsFrame();
}

export function useStartupProject(): {
  restoring: boolean;
  settled: boolean;
} {
  const { t } = useTranslation();
  // Consume a direct-file export before the shell and MapCanvas mount. Loading
  // it here gives it the same startup precedence as a ?url= deep link and, more
  // importantly, prevents the default-workspace initializer from replacing it.
  const [inlineProject] = useState(() => {
    try {
      if (useAppStore.getState().nativeDocumentCopyError !== null) {
        try {
          const held = parseInlineProjectFragment(window.location.hash);
          if (held?.layers.some(hasImportedDocumentCopyReference)) return held;
        } catch {
          // The normal consumer below still clears malformed payloads.
        }
      }
      return consumeInlineProjectFragment();
    } catch (error) {
      console.error("[GeoLibre] Could not load the direct-file project", error);
      return null;
    }
  });
  const [openedProjectPath] = useState(initialNativeProjectPath);
  const [forceBlankWorkspace] = useState(
    () => isBlankNewWindowLaunch() || isNewWindowQuery(window.location.search),
  );
  // Keep the workspace unmounted while a configured startup project is being
  // read. Otherwise MapCanvas is created from the empty project's defaults
  // (notably globe projection), and the asynchronous project restore has to
  // repair an already-live map. Besides showing the wrong projection during
  // startup, that lets MapLibre's projection events race the project preference
  // back into the store. Starting the shell only after loadProject makes the
  // startup project the map controller's initial state.
  //
  // Only a real restore gates the shell. The empty workspace needs its
  // projection applied before MapCanvas creates the map, but MapCanvas does that
  // in its own mount effect, which React runs *before* this component's -- so
  // the store is seeded here during the first render instead, and the launches
  // with nothing to restore (every browser and Jupyter-embed load, and desktop's
  // default mode) mount straight away with no spinner. Writing to the store
  // during render is safe here: it happens once, before any subscriber has
  // rendered, and re-running the initializer would set the same value.
  // The layers the Startup setting added to the untitled workspace, set by the
  // initializer below and read by the effect that fetches their features.
  const seededLayerIds = useRef<Set<string>>(new Set());
  const [restoring, setRestoring] = useState(() => {
    if (inlineProject) {
      const state = useAppStore.getState();
      // Preserve the launch payload for a reload after native access recovers.
      if (
        state.nativeDocumentCopyError === null ||
        !inlineProject.layers.some(hasImportedDocumentCopyReference)
      ) {
        state.loadProject(inlineProject, null, { rememberRecent: false });
      }
      return false;
    }
    const location =
      initialNativeCoordinateTarget() ?? coordinateTargetFromSearch(window.location.search);
    if (location && !hasExplicitLaunchPayload() && !openedProjectPath) {
      seededLayerIds.current = seedStartupLayers();
      applyDefaultWorkspace({
        ...startupDefaultWorkspace(useDesktopSettingsStore.getState().desktopSettings.startup),
        ...location,
      });
      seedLinkedMapCrs(location);
      return false;
    }
    const plan = currentStartupPlan(openedProjectPath, forceBlankWorkspace);
    if (plan.kind === "default") {
      seededLayerIds.current = seedStartupLayers();
      applyDefaultWorkspace(plan);
    }
    if (plan.kind === "restore") return true;
    seedLinkedMapCrs(location);
    return false;
  });
  const [settled, setSettled] = useState(!restoring);

  useEffect(() => {
    clearNewWindowQueryParam();
  }, []);

  // Fetch the features of the URL layers the seeding above added, and only
  // those. In an effect, not the initializer, so a render that is thrown away
  // fetches nothing.
  useEffect(() => {
    if (seededLayerIds.current.size > 0) void fetchStartupLayerData(seededLayerIds.current);
  }, []);

  // End native startup in the same synchronous render that reads its target.
  // Waiting for the passive effect would drop intents received after render.
  finishNativeCoordinateStartup();

  useEffect(() => {
    if (inlineProject) return;
    if (
      (initialNativeCoordinateTarget() || coordinateTargetFromSearch(window.location.search)) &&
      !hasExplicitLaunchPayload() &&
      !openedProjectPath
    )
      return;
    const plan = currentStartupPlan(openedProjectPath, forceBlankWorkspace);
    // Both other cases were settled by the initializer above.
    if (plan.kind !== "restore") return;
    const path = plan.path;
    const settings = useDesktopSettingsStore.getState().desktopSettings.startup;
    const openDefaultWorkspace = (options: { seedLayers?: boolean } = {}) => {
      // Only once the restore has given up: seeding bumps the project
      // generation, which would make a restore still in flight stand down.
      if (options.seedLayers) {
        const ids = seedStartupLayers();
        if (ids.size > 0) void fetchStartupLayerData(ids);
      }
      applyDefaultWorkspace(startupDefaultWorkspace(settings));
      setRestoring(false);
    };

    // The workspace this restore is allowed to replace. The XYZ probes below
    // reach the network, and the shell becomes interactive as soon as the gate
    // above expires (and immediately, on the browser paths that never gate), so
    // the user can open their own project first; `loadProject` swaps the whole
    // store with no unsaved-work prompt, so a restore that lost that race must
    // stand down.
    // `projectGeneration` is the discriminator rather than `projectPath`, which
    // File > New resets to the same `null` the app started on -- a restore
    // landing after that would clobber the new project and look identical to
    // landing on the untouched startup state.
    let restoringOver = useAppStore.getState().projectGeneration;

    let cancelled = false;
    // Bounded gate: mount the shell over the default workspace if the restore
    // has not settled in time. The restore itself is left running -- it can
    // still land, guarded by `restoringOver`/`isDirty` below -- so a merely slow
    // project is not lost, while a stalled one no longer holds a blank window.
    // No `projectGeneration`/`isDirty` check here, unlike the two paths below:
    // while the gate is up the shell is unmounted, so there is nothing the user
    // could have opened or edited for this to overwrite. That invariant is what
    // makes the omission safe -- rendering anything interactive behind the
    // spinner would break it, and this call would need the same guard.
    const gateTimer = window.setTimeout(() => {
      if (cancelled) return;
      console.warn(
        "[GeoLibre] Startup project restore is still pending; showing the default workspace meanwhile",
      );
      openDefaultWorkspace({ seedLayers: true });
      // Seeding the Startup setting's layers starts a new project. The restore
      // may still replace this workspace while the user has not touched it, so
      // move its ownership check onto the seeded workspace instead of making
      // it stand down.
      restoringOver = useAppStore.getState().projectGeneration;
    }, RESTORE_GATE_TIMEOUT_MS);
    // `cancelled` alone would leave a discarded run's read and XYZ probes in
    // flight; the signal ends them, matching `useProjectUrlLoader`.
    const abortController = new AbortController();
    void (async () => {
      try {
        const result = await openRecentProjectFile(path, abortController.signal);
        const project = await resolveProjectXyzLayers(result.project, abortController.signal);
        if (cancelled) return;
        // `isDirty` too: editing the startup workspace in place (dropping a file
        // on the map) leaves the generation untouched but is still work to keep.
        const { projectGeneration, isDirty } = useAppStore.getState();
        if (projectGeneration !== restoringOver || isDirty) return;
        useAppStore.getState().loadProject(project, result.path);
        // Kept on screen: the project may be missing changes made to the file
        // since, and the user should not keep working without knowing.
        if (result.fromStoredCopy) {
          notify.warning(t("settings.startup.storedCopyWarning"), {
            dedupeKey: "stored-project-copy",
            durationMs: null,
          });
        }
      } catch (error) {
        if (cancelled) return;
        if (error instanceof RecentProjectGoneError) {
          useAppStore.getState().forgetRecentProject(path);
          // Re-read the preference rather than trusting the snapshot taken
          // before the await: the user may have picked a different startup
          // project while this load was in flight, and clearing that newer
          // choice because an older path turned out to be gone would be wrong.
          const current = useDesktopSettingsStore.getState().desktopSettings;
          if (current.startup.mode === "specific" && current.startup.projectPath === path) {
            // Clear only the project selection. `globeByDefault` describes the
            // empty workspace, not the missing file, so resetting the whole
            // block would silently flip a saved Mercator preference back to
            // globe on the next launch.
            useDesktopSettingsStore.getState().setDesktopSettings({
              ...current,
              startup: {
                ...current.startup,
                mode: DEFAULT_STARTUP_SETTINGS.mode,
                projectPath: DEFAULT_STARTUP_SETTINGS.projectPath,
                projectName: DEFAULT_STARTUP_SETTINGS.projectName,
              },
            });
          }
        }
        console.warn("Could not restore the startup project.", error);
        // Same ownership test as the success path. Once the gate above expires
        // the shell is live, so a failure arriving after that must not reset the
        // projection of a workspace the user has since opened or edited -- nor
        // claim in the banner that the default workspace was opened for them.
        // Both cleanups above are unconditional on purpose: a project file that
        // is gone stays gone whoever owns the workspace now.
        const { projectGeneration, isDirty } = useAppStore.getState();
        if (projectGeneration !== restoringOver || isDirty) return;
        // A warning toast (8 s, like the banner it replaced): the app is usable,
        // just not with the project the user asked to start with.
        notify.warning(t("settings.startup.loadWarning"), { dedupeKey: "startup-project" });
        openDefaultWorkspace({ seedLayers: true });
      } finally {
        window.clearTimeout(gateTimer);
        // `settled` deliberately waits for the restore itself, not the gate
        // timer: opening the deployment `openPanel` over the default workspace
        // would leave it open once a late restore replaces that workspace.
        if (!cancelled) {
          setRestoring(false);
          setSettled(true);
        }
      }
    })();
    return () => {
      cancelled = true;
      abortController.abort();
      window.clearTimeout(gateTimer);
    };
    // Startup restoration is intentionally one-shot. In particular, changing
    // language must not reopen this project over the user's current workspace.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inlineProject, openedProjectPath]);

  return { restoring, settled };
}

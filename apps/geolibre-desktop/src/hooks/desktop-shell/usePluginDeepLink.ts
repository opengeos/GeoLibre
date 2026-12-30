import { useAppStore } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import i18next from "i18next";
import {
  checkPluginApiCompatibility,
  formatPluginApiIncompatibility,
  isViewerBlockedPlugin,
  resolveHostPluginApiVersion,
} from "@geolibre/plugins/runtime";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import {
  matchRegistryDeepLinkNames,
  pluginDeepLinkFromSearch,
  pluginDeepLinkNames,
} from "../../lib/plugin-deep-link";
import { pluginManifestUrlsForIds, type HeldBackPluginBundle } from "../../lib/external-plugins";
import { notify } from "../../lib/notify";
import { scrubForIssueReport } from "../../lib/issue-report";
import {
  fetchPluginRegistry,
  isHeldBackUpdate,
  pinRegistryEntryBundle,
  satisfiesMinVersion,
  type PluginRegistryEntry,
} from "../../lib/plugin-registry";
import { awaitingEntryState, deepLinkSettled } from "../../lib/settle-gate";
import { mergeStringLists } from "../../lib/string-lists";
import {
  activateDeepLinkedPlugin,
  createAppAPI,
  DEEP_LINKABLE_PLUGIN_IDS,
  getExternalPluginHeldBack,
  getExternalPluginLoadIssues,
  getPluginManager,
  markPluginDeepLinkSettled,
  subscribeToExternalPluginLoads,
  upgradeExternalPlugin,
} from "../usePlugins";
import { useDesktopSettingsStore } from "../useDesktopSettings";
import type { LayoutOptions } from "../useLayoutOptions";

interface PluginDeepLinkOptions {
  mapControllerRef: RefObject<MapEngine | null>;
  enforceViewerPlugins: () => void;
  /**
   * `viewer`: whether the app runs in the read-only `layout=viewer` preset.
   * `viewerDrawing`: whether that viewer lets the geometry editor run
   * (`?layout=viewer&draw`).
   */
  layoutOptions: Pick<LayoutOptions, "viewer" | "viewerDrawing">;
  externalPluginsReady: boolean;
  mapReadyGeneration: number;
  /**
   * Whether a `?url=` project the page opened with has finished loading (or
   * failed). `true` when there is none. Only its first `true` matters: the
   * loader's "loaded" state later decays back to idle.
   */
  projectUrlSettled: boolean;
}

/** A registry plugin a `?plugin=` link names that cannot open without the user's consent. */
export interface PendingRegistryPlugin {
  entry: PluginRegistryEntry;
  /**
   * Set when the plugin is installed and its new version is held back; unset
   * when not installed. `installedUrl` is the manifest URL as the settings spell
   * it, which the held-back bundle is recorded under.
   */
  heldBack?: HeldBackPluginBundle & { installedUrl: string };
}

/** Registry plugins a `?plugin=` link names that await the user's trust decision. */
export interface RegistryPluginDeepLinkState {
  /** Registry plugins to install or to update, shown in the trust prompt. */
  pending: PendingRegistryPlugin[];
  /** Install or update the pending plugins and activate them. */
  trust: () => void;
  /** Dismiss the prompt for this page load without installing or updating anything. */
  dismiss: () => void;
}

/** A manifest URL in the spelling the registry uses, so stored URLs compare equal. */
function canonicalUrl(url: string): string {
  try {
    return new URL(url.trim()).href;
  } catch {
    return url.trim();
  }
}

/** Whether the plugin with the entry's id was loaded from the entry's own manifest. */
function isLoadedFromEntry(entry: PluginRegistryEntry): boolean {
  return pluginManifestUrlsForIds([entry.id]).some(
    (url) => canonicalUrl(url) === canonicalUrl(entry.manifestUrl),
  );
}

const subscribeToPluginManager = (listener: () => void) => getPluginManager().subscribe(listener);
const getPluginManagerVersion = () => getPluginManager().getVersion();

/**
 * Logs and surfaces a deep-linked plugin that threw while activating. The link
 * asked for it by name, so failing silently would leave the user guessing.
 *
 * @param id - The plugin id from the `?plugin=` link.
 * @param error - What activation threw.
 */
function reportActivationFailure(id: string, error: unknown): void {
  console.error(`[GeoLibre] Could not activate the plugin "${id}"`, error);
  notify.error(i18next.t("notifications.pluginActivateFailed", { id }), {
    // A plugin error can embed a keyed URL; never show a token on screen.
    description: error instanceof Error ? scrubForIssueReport(error.message) : undefined,
    error,
  });
}

/**
 * Accepts the update the prompt showed, as Update does in Manage Plugins, then
 * opens the plugin. A failed update or an activation that throws is shown, since
 * the prompt is already closed; a refused activation is only logged, as it is for
 * any other plugin in the link.
 *
 * @param entry - The registry entry of the plugin.
 * @param installedUrl - Its manifest URL as the settings spell it.
 * @param search - The query the page opened with.
 * @param mapControllerRef - The map engine.
 */
async function updateAndActivate(
  entry: PluginRegistryEntry,
  installedUrl: string,
  search: string,
  mapControllerRef: RefObject<MapEngine | null>,
): Promise<void> {
  try {
    await upgradeExternalPlugin(installedUrl, mapControllerRef, entry.version, entry.bundleSha256);
  } catch (error) {
    console.error(`[GeoLibre] Could not update the plugin "${entry.id}"`, error);
    notify.error(i18next.t("notifications.pluginUpdateFailed", { id: entry.id }), {
      description: error instanceof Error ? scrubForIssueReport(error.message) : undefined,
      error,
    });
    return;
  }
  try {
    if (!(await activateDeepLinkedPlugin(entry.id, mapControllerRef))) {
      console.warn(`[GeoLibre] The plugin "${entry.id}" from the ?plugin= link did not activate.`);
      return;
    }
    // An install re-runs the plugin scan, and the restore that follows hands the
    // plugin the link's own parameters. An update does not, so do it here, for
    // this plugin alone: the others already handled them.
    await getPluginManager().handleUrlParameters(
      new URLSearchParams(search),
      createAppAPI(mapControllerRef),
      `${useAppStore.getState().projectGeneration}:${search}`,
      entry.id,
    );
  } catch (error) {
    reportActivationFailure(entry.id, error);
  }
}

/**
 * Whether this GeoLibre can run a registry entry, so the prompt may offer it.
 * Warns when it cannot.
 */
function canPrompt(entry: PluginRegistryEntry): boolean {
  if (!satisfiesMinVersion(__GEOLIBRE_VERSION__, entry.minGeoLibreVersion)) {
    console.warn(
      `[GeoLibre] Ignoring "${entry.id}" in the ?plugin= link: it needs GeoLibre ${entry.minGeoLibreVersion} or newer.`,
    );
    return false;
  }
  const apiCompatibility = checkPluginApiCompatibility(entry, resolveHostPluginApiVersion());
  if (!apiCompatibility.compatible) {
    const message = formatPluginApiIncompatibility(
      entry.name,
      apiCompatibility.declaredApiVersion,
      apiCompatibility.hostApiVersion,
      apiCompatibility.reason,
    );
    console.warn(`[GeoLibre] Ignoring "${entry.id}" in the ?plugin= link: ${message}`);
    notify.warning(message);
    return false;
  }
  return true;
}

/**
 * Activates the built-in plugins a `?plugin=<id>` deep link names, once per
 * page load, e.g. `…/?plugin=swipe` or `…/?plugin=maplibre-gl-time-slider`.
 *
 * It waits for the map and for any `?url=` project: restoring a loaded
 * project's plugin state deactivates every plugin the project does not list,
 * so activating earlier would be undone. Call it after `usePluginStateRestore`
 * so, in the commit a project loads in, the restore runs first. Consent-gated
 * plugins are never activated (see `DEEP_LINKABLE_PLUGIN_IDS`), nor are the
 * editing plugins `layout=viewer` blocks; the viewer guard is still re-asserted
 * afterwards.
 *
 * A name that is no built-in plugin is looked up in the official plugin registry
 * by id. A registry plugin that is already installed is activated like a
 * built-in one; one that is not is never loaded silently: it is returned in
 * `pending` for a trust prompt, and only "Trust and load" installs and
 * activates it. An installed one whose new version is held back is offered as an
 * update in the same prompt. In the read-only viewer an installed registry plugin
 * still activates, but one that is not installed, or is held back, is skipped with
 * a warning: the viewer has no place to prompt and never installs plugins.
 *
 * @param options - The map engine, the viewer guard, and the readiness signals.
 * @returns The registry plugins awaiting the user's decision.
 */
export function usePluginDeepLink({
  mapControllerRef,
  enforceViewerPlugins,
  layoutOptions: { viewer, viewerDrawing },
  externalPluginsReady,
  mapReadyGeneration,
  projectUrlSettled,
}: PluginDeepLinkOptions): RegistryPluginDeepLinkState {
  // The query the page opened with: plugins rewrite the address once they run.
  const linkSearch = useMemo(
    () => (typeof window === "undefined" ? "" : window.location.search),
    [],
  );
  const targets = useMemo(
    () => pluginDeepLinkFromSearch(linkSearch, DEEP_LINKABLE_PLUGIN_IDS),
    [linkSearch],
  );
  const handled = useRef(false);
  const projectSettled = useRef(false);
  const [pending, setPending] = useState<PendingRegistryPlugin[]>([]);
  // Registry plugins the user trusted, activated as each one loads.
  const [awaiting, setAwaiting] = useState<PluginRegistryEntry[]>([]);
  // The link's own activations are done once its names are resolved and no
  // registry plugin is left waiting for a trust decision or still activating.
  const [linkResolved, setLinkResolved] = useState(false);
  const [activating, setActivating] = useState(0);
  const loadIssues = useSyncExternalStore(
    subscribeToExternalPluginLoads,
    getExternalPluginLoadIssues,
    getExternalPluginLoadIssues,
  );
  const managerVersion = useSyncExternalStore(
    subscribeToPluginManager,
    getPluginManagerVersion,
    getPluginManagerVersion,
  );

  useEffect(() => {
    if (projectUrlSettled) projectSettled.current = true;
    if (!projectSettled.current) return;
    // No link to activate; settled once the `?url=` project has, so a URL load
    // does not run ahead of that project's plugins.
    if (!targets) {
      markPluginDeepLinkSettled();
      return;
    }
    if (handled.current) return;
    if (!externalPluginsReady || !mapReadyGeneration) return;
    if (!mapControllerRef.current) return;
    handled.current = true;

    void (async () => {
      // One at a time so plugins sharing an exclusive group resolve in link
      // order (the last one wins), as they would clicked from the menu.
      for (const id of targets.pluginIds) {
        // Skipped rather than left to the guard: activating would mount the
        // editing control for a moment and record it in the project's plugin
        // state, so every later restore would bring it back.
        if (isViewerBlockedPlugin(id, { viewer, drawing: viewerDrawing })) continue;
        try {
          if (!(await activateDeepLinkedPlugin(id, mapControllerRef))) {
            console.warn(`[GeoLibre] The plugin "${id}" from the ?plugin= link did not activate.`);
          }
        } catch (error) {
          reportActivationFailure(id, error);
        }
      }
      await resolveRegistryNames(targets.unknown);
    })().finally(() => {
      enforceViewerPlugins();
      setLinkResolved(true);
    });

    /**
     * Resolves the names no built-in plugin claimed against the registry:
     * activates the installed ones, queues the rest for the trust prompt, and
     * warns about names that match nothing.
     */
    async function resolveRegistryNames(names: string[]): Promise<void> {
      if (names.length === 0) return;
      let unknown = names;
      try {
        const registry = await fetchPluginRegistry();
        const matches = matchRegistryDeepLinkNames(names, registry.entries);
        unknown = matches.unknown;
        const installedUrls = new Map(
          useDesktopSettingsStore
            .getState()
            .desktopSettings.pluginManifestUrls.map((url) => [canonicalUrl(url), url] as const),
        );
        const toPrompt: PendingRegistryPlugin[] = [];
        for (const entry of matches.entries) {
          const loaded = getPluginManager()
            .list()
            .some((plugin) => plugin.id === entry.id);
          const installedUrl = installedUrls.get(entry.manifestUrl);
          if (installedUrl !== undefined) {
            const heldBack = getExternalPluginHeldBack().get(installedUrl);
            if (!loaded && heldBack && isHeldBackUpdate(entry, heldBack)) {
              if (viewer) {
                console.warn(
                  `[GeoLibre] Ignoring "${entry.id}" in the ?plugin= link: its update is held back, and layout=viewer never accepts updates.`,
                );
              } else if (canPrompt(entry)) {
                toPrompt.push({ entry, heldBack: { ...heldBack, installedUrl } });
              }
              continue;
            }
            // Contained per entry so one throwing plugin neither hides the
            // others nor drops the ones still waiting for the trust prompt.
            try {
              if (
                loaded &&
                isLoadedFromEntry(entry) &&
                (await activateDeepLinkedPlugin(entry.id, mapControllerRef))
              ) {
                continue;
              }
              console.warn(
                `[GeoLibre] The plugin "${entry.id}" from the ?plugin= link did not activate.`,
              );
            } catch (error) {
              reportActivationFailure(entry.id, error);
            }
          } else if (loaded) {
            // The id belongs to a plugin this entry would not replace.
            console.warn(
              `[GeoLibre] Ignoring "${entry.id}" in the ?plugin= link: a plugin with that id is already loaded.`,
            );
          } else if (viewer) {
            // The read-only viewer has nowhere to ask, so it never installs plugins.
            console.warn(
              `[GeoLibre] Ignoring "${entry.id}" in the ?plugin= link: it is not installed, and layout=viewer never installs plugins.`,
            );
          } else if (canPrompt(entry)) {
            toPrompt.push({ entry });
          }
        }
        setPending(toPrompt);
      } catch (error) {
        console.warn(
          "[GeoLibre] Could not look up the ?plugin= link in the plugin registry",
          error,
        );
      }
      if (unknown.length > 0) {
        // The valid names go last, after a fixed label: the docs check in
        // e2e/plugin-deep-link.spec.ts reads them from this message.
        console.warn(
          `[GeoLibre] Ignoring unknown plugin(s) in the ?plugin= link: ${unknown.join(", ")}. ` +
            `Valid names: ${pluginDeepLinkNames(DEEP_LINKABLE_PLUGIN_IDS).join(", ")}`,
        );
      }
    }
  }, [
    targets,
    enforceViewerPlugins,
    viewer,
    viewerDrawing,
    externalPluginsReady,
    mapReadyGeneration,
    projectUrlSettled,
    mapControllerRef,
  ]);

  // Once a trusted plugin's manifest has loaded (installing re-runs the external
  // plugin scan), open it as a built-in link target would be. One whose manifest
  // failed to load is dropped with a warning, since the dialog is already closed.
  useEffect(() => {
    if (awaiting.length === 0) return;
    const loadedIds = new Set(
      getPluginManager()
        .list()
        .map((plugin) => plugin.id),
    );
    const state = (entry: PluginRegistryEntry) =>
      awaitingEntryState({
        loadedFromEntry: loadedIds.has(entry.id) && isLoadedFromEntry(entry),
        hasLoadIssue: loadIssues.has(entry.manifestUrl),
      });
    const ready = awaiting.filter((entry) => state(entry) === "ready");
    // A manifest that reported a load issue is failed even when another plugin
    // already holds the id, so it cannot hold the startup gate until the deadline.
    const failed = awaiting.filter((entry) => state(entry) === "failed");
    if (ready.length === 0 && failed.length === 0) return;
    setAwaiting((entries) =>
      entries.filter((entry) => !ready.includes(entry) && !failed.includes(entry)),
    );
    for (const entry of failed) {
      console.warn(
        `[GeoLibre] The plugin "${entry.id}" from the ?plugin= link did not load: ${loadIssues.get(entry.manifestUrl)}`,
      );
    }
    if (ready.length === 0) return;
    setActivating((count) => count + 1);
    void (async () => {
      for (const { id } of ready) {
        try {
          if (!(await activateDeepLinkedPlugin(id, mapControllerRef))) {
            console.warn(`[GeoLibre] The plugin "${id}" from the ?plugin= link did not activate.`);
          }
        } catch (error) {
          reportActivationFailure(id, error);
        }
      }
    })().finally(() => setActivating((count) => count - 1));
  }, [awaiting, managerVersion, loadIssues, mapControllerRef]);

  // Only now can a URL load count on the link's plugins having registered
  // their handlers. A plugin still waiting for the user is bounded by the
  // load's own deadline.
  useEffect(() => {
    if (
      targets &&
      deepLinkSettled({
        linkResolved,
        pending: pending.length,
        awaiting: awaiting.length,
        activating,
      })
    ) {
      markPluginDeepLinkSettled();
    }
  }, [targets, linkResolved, pending.length, awaiting.length, activating]);

  const trust = useCallback(() => {
    if (pending.length === 0) return;
    setPending([]);
    setActivating((count) => count + 1);
    void (async () => {
      // Updates first: installing changes the settings, and the plugin scan that
      // follows would fetch the held-back bundles again while they are replaced.
      for (const { entry, heldBack } of pending) {
        if (heldBack) {
          await updateAndActivate(entry, heldBack.installedUrl, linkSearch, mapControllerRef);
        }
      }
      const installs = pending.filter(({ heldBack }) => !heldBack).map(({ entry }) => entry);
      if (installs.length === 0) return;
      // Pin each reviewed hash before the URLs are installed and loaded.
      installs.forEach(pinRegistryEntryBundle);
      const current = useDesktopSettingsStore.getState().desktopSettings;
      useDesktopSettingsStore.getState().setDesktopSettings({
        ...current,
        pluginManifestUrls: mergeStringLists(
          current.pluginManifestUrls,
          installs.map((entry) => entry.manifestUrl),
        ),
      });
      setAwaiting((entries) => [...entries, ...installs]);
    })().finally(() => setActivating((count) => count - 1));
  }, [pending, linkSearch, mapControllerRef]);

  const dismiss = useCallback(() => setPending([]), []);

  return { pending, trust, dismiss };
}

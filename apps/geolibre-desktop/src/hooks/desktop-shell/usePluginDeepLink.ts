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
import { pluginManifestUrlsForIds } from "../../lib/external-plugins";
import { notify } from "../../lib/notify";
import { scrubForIssueReport } from "../../lib/issue-report";
import {
  fetchPluginRegistry,
  pinRegistryEntryBundle,
  registryEntryBlocker,
  registryEntryBlockerMessageKey,
  satisfiesMinVersion,
  type PluginRegistryEntry,
} from "../../lib/plugin-registry";
import { awaitingEntryState, deepLinkSettled } from "../../lib/settle-gate";
import { mergeStringLists } from "../../lib/string-lists";
import {
  activateDeepLinkedPlugin,
  DEEP_LINKABLE_PLUGIN_IDS,
  getExternalPluginLoadIssues,
  getPluginManager,
  markPluginDeepLinkSettled,
  subscribeToExternalPluginLoads,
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

/** Registry plugins a `?plugin=` link names that await the user's trust decision. */
export interface RegistryPluginDeepLinkState {
  /** Registry entries not yet installed, shown in the trust prompt. */
  pending: PluginRegistryEntry[];
  /** Install the pending plugins (their manifest URLs) and activate them. */
  trust: () => void;
  /** Dismiss the prompt for this page load without installing anything. */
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
 * activates it. In the read-only viewer an installed registry plugin still
 * activates, but one that is not installed is skipped with a warning: the
 * viewer has no place to prompt and never installs plugins.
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
  const targets = useMemo(
    () =>
      typeof window === "undefined"
        ? null
        : pluginDeepLinkFromSearch(window.location.search, DEEP_LINKABLE_PLUGIN_IDS),
    [],
  );
  const handled = useRef(false);
  const projectSettled = useRef(false);
  const [pending, setPending] = useState<PluginRegistryEntry[]>([]);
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
        const installedUrls = new Set(
          useDesktopSettingsStore.getState().desktopSettings.pluginManifestUrls.map(canonicalUrl),
        );
        const toPrompt: PluginRegistryEntry[] = [];
        for (const entry of matches.entries) {
          const loaded = getPluginManager()
            .list()
            .some((plugin) => plugin.id === entry.id);
          const blocker = registryEntryBlocker(entry);
          if (installedUrls.has(entry.manifestUrl)) {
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
          } else if (!satisfiesMinVersion(__GEOLIBRE_VERSION__, entry.minGeoLibreVersion)) {
            console.warn(
              `[GeoLibre] Ignoring "${entry.id}" in the ?plugin= link: it needs GeoLibre ${entry.minGeoLibreVersion} or newer.`,
            );
          } else if (blocker) {
            // A link installs only entries that pass the deployment policy's
            // hash and signature gates; the rest is refused where the user
            // can see it, since the link gave them no other feedback.
            const reason = i18next.t(registryEntryBlockerMessageKey(blocker));
            console.warn(`[GeoLibre] Ignoring "${entry.id}" in the ?plugin= link: ${reason}`);
            notify.warning(i18next.t("notifications.pluginLinkBlocked", { id: entry.id, reason }));
          } else {
            const apiCompatibility = checkPluginApiCompatibility(
              entry,
              resolveHostPluginApiVersion(),
            );
            if (!apiCompatibility.compatible) {
              const message = formatPluginApiIncompatibility(
                entry.name,
                apiCompatibility.declaredApiVersion,
                apiCompatibility.hostApiVersion,
                apiCompatibility.reason,
              );
              console.warn(`[GeoLibre] Ignoring "${entry.id}" in the ?plugin= link: ${message}`);
              notify.warning(message);
            } else {
              toPrompt.push(entry);
            }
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
    // Pin each reviewed hash before the URLs are installed and loaded.
    pending.forEach((entry) => pinRegistryEntryBundle(entry));
    const current = useDesktopSettingsStore.getState().desktopSettings;
    useDesktopSettingsStore.getState().setDesktopSettings({
      ...current,
      pluginManifestUrls: mergeStringLists(
        current.pluginManifestUrls,
        pending.map((entry) => entry.manifestUrl),
      ),
    });
    setAwaiting((entries) => [...entries, ...pending]);
    setPending([]);
  }, [pending]);

  const dismiss = useCallback(() => setPending([]), []);

  return { pending, trust, dismiss };
}

import { isAllowedPluginManifestUrl } from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import {
  checkPluginApiCompatibility,
  resolveHostPluginApiVersion,
} from "@geolibre/plugins/runtime";
import { invoke } from "@tauri-apps/api/core";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
} from "@geolibre/ui";
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  Download,
  ExternalLink,
  FolderOpen,
  Loader2,
  Package,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactElement,
  type RefObject,
} from "react";
import type { TFunction } from "i18next";
import { Trans, useTranslation } from "react-i18next";
import { useDesktopSettingsStore } from "../../hooks/useDesktopSettings";
import {
  getExternalPluginHeldBack,
  getExternalPluginLoadIssues,
  getPluginManager,
  installPluginArchive,
  installPluginArchiveFromFile,
  listPluginArchivesFromFile,
  reloadPluginArchiveFromFile,
  subscribeToExternalPluginLoads,
  uninstallPluginArchiveFromFile,
  upgradeExternalPlugin,
} from "../../hooks/usePlugins";
import {
  getExternalPluginTrustRecords,
  PluginPolicyError,
  pluginManifestUrlsForIds,
  subscribeToExternalPluginTrust,
  type InstalledWebPlugin,
} from "../../lib/external-plugins";
import { registryEntryTrustLevel, type PluginTrustRecord } from "../../lib/plugin-trust-level";
import { PluginTrustBadges } from "./PluginTrustBadges";
import {
  fetchPluginRegistry,
  isNewerVersion,
  pinRegistryEntryBundle,
  registryEntryBlocker,
  type RegistrySignatureState,
  satisfiesMinVersion,
  type PluginRegistryEntry,
} from "../../lib/plugin-registry";
import { mergeStringLists } from "../../lib/string-lists";
import {
  isTauri,
  openLocalDataFileWithFallback,
  pickLocalPathWithFallback,
} from "../../lib/tauri-io";
import { openExternalLink } from "../../lib/open-external";
import { notify } from "../../lib/notify";
import { pluginDisplayName } from "../../lib/plugin-display-name";
import { getDeploymentPolicy } from "../../lib/deployment-env";
import { useDeploymentPolicy } from "../../hooks/useDeploymentPolicy";
import {
  evaluatePlugin,
  pluginPolicyDenialMessage,
  type PluginPolicyDenial,
} from "../../lib/plugin-policy";

type PolicyErrorState = { message: string; policyDenial?: PluginPolicyDenial };
function renderPolicyError(error: PolicyErrorState, t: TFunction): string {
  return error.policyDenial ? pluginPolicyDenialMessage(error.policyDenial, t) : error.message;
}

/**
 * Plugin policy denials only ever cross the thrown-error boundary as a
 * `PluginPolicyError` (see enforcePluginPolicy), so narrow on the class rather
 * than duck-typing a `policyDenial` property.
 */
function policyDenialForError(error: unknown): { policyDenial?: PluginPolicyDenial } {
  return error instanceof PluginPolicyError ? { policyDenial: error.policyDenial } : {};
}

type ManageSection = "all" | "installed" | "not-installed" | "upgradeable" | "settings";

type RegistryState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; entries: PluginRegistryEntry[]; signature: RegistrySignatureState };

const APP_VERSION = __GEOLIBRE_VERSION__;

// Stable empty reference so the visibleEntries memo doesn't churn on every
// render while the registry is loading or errored.
const EMPTY_ENTRIES: PluginRegistryEntry[] = [];

// Module-level store bindings so useSyncExternalStore sees a stable subscribe /
// snapshot identity and doesn't re-subscribe on every render.
const subscribeToPluginManager = (listener: () => void) => getPluginManager().subscribe(listener);
const getPluginManagerVersion = () => getPluginManager().getVersion();

type ManagePluginsTransProps = {
  i18nKey: "managePlugins.description";
  components: Record<string, ReactElement>;
};

const ManagePluginsTrans = Trans as ComponentType<ManagePluginsTransProps>;

interface ManagePluginsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mapControllerRef: RefObject<MapEngine | null>;
}

export function ManagePluginsDialog({
  open,
  onOpenChange,
  mapControllerRef,
}: ManagePluginsDialogProps) {
  const { t } = useTranslation();
  const desktopSettings = useDesktopSettingsStore((s) => s.desktopSettings);
  const setDesktopSettings = useDesktopSettingsStore((s) => s.setDesktopSettings);
  const policy = useDeploymentPolicy();
  const allowSideload = policy?.plugins?.sideload !== false;
  const policyRegistryUrl = policy?.plugins?.registryUrl;

  const [section, setSection] = useState<ManageSection>("all");
  const [registry, setRegistry] = useState<RegistryState>({
    status: "loading",
  });
  const [query, setQuery] = useState("");
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [actionError, setActionError] = useState<(PolicyErrorState & { id: string }) | null>(null);
  const [newDirectory, setNewDirectory] = useState("");
  const directoryDraftVersionRef = useRef(0);
  const [newManifestUrl, setNewManifestUrl] = useState("");
  const [directoryError, setDirectoryError] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<PolicyErrorState | null>(null);
  const [installNotice, setInstallNotice] = useState<string | null>(null);
  const [webPlugins, setWebPlugins] = useState<InstalledWebPlugin[]>([]);

  // Plugins installed from a `.zip` file (desktop app-data dir or browser IndexedDB).
  const refreshWebPlugins = useCallback(async () => {
    try {
      setWebPlugins(await listPluginArchivesFromFile());
    } catch {
      setWebPlugins([]);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void refreshWebPlugins();
  }, [open, refreshWebPlugins]);

  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const abortController = new AbortController();
    setRegistry({ status: "loading" });
    setConfirmRemoveId(null);
    setInstallError(null);
    setInstallNotice(null);
    // Don't reset busyId here: an in-flight upgrade's finally block owns it.
    // Clearing it on Refresh would re-enable the Update button mid-flight and
    // could start a second concurrent upgrade for the same manifest URL.
    // Note: closing and reopening the dialog mid-upgrade remounts the component
    // with busyId null, so the button is briefly clickable again; the per-URL
    // coalescing lock in reloadExternalUrlPlugin keeps that from double-running.
    setActionError(null);
    fetchPluginRegistry(undefined, abortController.signal)
      .then((result) => {
        if (!cancelled) {
          setRegistry({ status: "ready", entries: result.entries, signature: result.signature });
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const timedOut = error instanceof DOMException && error.name === "AbortError";
        setRegistry({
          status: "error",
          message: timedOut
            ? "Plugin registry request timed out. Check your connection and try again."
            : error instanceof Error
              ? error.message
              : tRef.current("managePlugins.errorLoadRegistry"),
        });
      });
    return () => {
      cancelled = true;
      // Abort the in-flight request so closing/refreshing the dialog doesn't
      // leave it running to completion on a slow connection.
      abortController.abort();
    };
  }, [open, reloadToken, policyRegistryUrl]);

  // Re-render when the plugin manager changes so installed/version state stays
  // live as plugins register, unregister, or upgrade. The version drives the
  // loadedVersions memo so it only rebuilds when the manager actually changes.
  const managerVersion = useSyncExternalStore(
    subscribeToPluginManager,
    getPluginManagerVersion,
    getPluginManagerVersion,
  );
  const loadedVersions = useMemo(() => {
    const versions = new Map<string, string>();
    for (const plugin of getPluginManager().list()) {
      versions.set(plugin.id, plugin.version);
    }
    return versions;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- managerVersion invalidates this memo when the external plugin manager changes
  }, [managerVersion]);
  const externalLoadIssues = useSyncExternalStore(
    subscribeToExternalPluginLoads,
    getExternalPluginLoadIssues,
    getExternalPluginLoadIssues,
  );

  const heldBack = useSyncExternalStore(
    subscribeToExternalPluginLoads,
    getExternalPluginHeldBack,
    getExternalPluginHeldBack,
  );

  // Trust level and runtime of each loaded external plugin (GS-013, SEC-01).
  const trustRecords = useSyncExternalStore(
    subscribeToExternalPluginTrust,
    getExternalPluginTrustRecords,
    getExternalPluginTrustRecords,
  );

  const installedSet = useMemo(
    () => new Set(desktopSettings.pluginManifestUrls.map((url) => url.trim())),
    [desktopSettings.pluginManifestUrls],
  );

  // entry.manifestUrl is already trimmed/absolute (normalizeEntry resolves it
  // through new URL(...)), so only the user-supplied installedSet needs trimming.
  const isInstalled = useCallback(
    (entry: PluginRegistryEntry) => installedSet.has(entry.manifestUrl),
    [installedSet],
  );
  // An update is available only when the registry version is strictly newer
  // than the loaded one (directional, not any mismatch). isNewerVersion orders
  // a pre-release below its release, so an rc user is offered the GA build.
  // A bundle the SHA-256 pin held back is also an update when the registry
  // announces exactly the version now served and it is newer than the pinned one
  // (a pin written before versions were recorded has none to compare, so the
  // match with the registry stands in). Any other change stays a failure.
  const isHeldBackUpdate = useCallback(
    (entry: PluginRegistryEntry) => {
      const held = heldBack.get(entry.manifestUrl);
      return (
        isInstalled(entry) &&
        held !== undefined &&
        held.pluginId === entry.id &&
        held.version === entry.version &&
        (held.pinnedVersion === null || isNewerVersion(entry.version, held.pinnedVersion))
      );
    },
    [heldBack, isInstalled],
  );
  const isUpgradeable = useCallback(
    (entry: PluginRegistryEntry) => {
      if (isHeldBackUpdate(entry)) return true;
      const loaded = loadedVersions.get(entry.id);
      const ownsLoadedPlugin = pluginManifestUrlsForIds([entry.id]).includes(entry.manifestUrl);
      return (
        isInstalled(entry) &&
        ownsLoadedPlugin &&
        loaded !== undefined &&
        isNewerVersion(entry.version, loaded)
      );
    },
    [isHeldBackUpdate, isInstalled, loadedVersions],
  );

  // True when the entry is in settings (so the badge reads "Installed") but the
  // plugin manager has not registered it yet — the async load is still pending
  // or failed. Used to show a "Loading…" state instead of a premature
  // "Installed" confirmation.
  const isLoadPending = useCallback(
    (entry: PluginRegistryEntry) => isInstalled(entry) && !loadedVersions.has(entry.id),
    [isInstalled, loadedVersions],
  );

  const refresh = useCallback(() => setReloadToken((token) => token + 1), []);

  const installUrl = useCallback(
    (url: string, registryEntry?: PluginRegistryEntry) => {
      if (registryEntry) {
        if (!evaluatePlugin(registryEntry.id, "registry", getDeploymentPolicy()).allowed) return;
        // No reviewed hash (or required publisher signature), no install.
        if (registryEntryBlocker(registryEntry)) return;
      } else if (getDeploymentPolicy()?.plugins?.sideload === false) {
        return;
      }
      // Pin the reviewed hash first, so the load that the settings change
      // triggers checks the download against it.
      if (registryEntry) pinRegistryEntryBundle(registryEntry);
      const current = useDesktopSettingsStore.getState().desktopSettings;
      setDesktopSettings({
        ...current,
        pluginManifestUrls: mergeStringLists(current.pluginManifestUrls, [url.trim()]),
      });
    },
    [setDesktopSettings],
  );

  const uninstallUrl = useCallback(
    (url: string) => {
      const trimmed = url.trim();
      const current = useDesktopSettingsStore.getState().desktopSettings;
      setDesktopSettings({
        ...current,
        pluginManifestUrls: current.pluginManifestUrls.filter((entry) => entry.trim() !== trimmed),
      });
    },
    [setDesktopSettings],
  );

  const handleUpgrade = useCallback(
    async (entry: PluginRegistryEntry) => {
      if (!evaluatePlugin(entry.id, "registry", getDeploymentPolicy()).allowed) return;
      const blocker = registryEntryBlocker(entry);
      if (blocker) {
        setActionError({
          id: entry.id,
          message: t(
            blocker === "unpinned" ? "managePlugins.unpinnedEntry" : "managePlugins.unsignedEntry",
          ),
        });
        return;
      }
      setActionError(null);
      setBusyId(entry.id);
      try {
        // A held-back bundle is consented to at the version the card showed.
        const expectedVersion = isHeldBackUpdate(entry) ? entry.version : undefined;
        await upgradeExternalPlugin(
          entry.manifestUrl,
          mapControllerRef,
          expectedVersion,
          entry.bundleSha256,
        );
      } catch (error: unknown) {
        setActionError({
          id: entry.id,
          message: error instanceof Error ? error.message : t("managePlugins.errorUpdate"),
          ...policyDenialForError(error),
        });
      } finally {
        setBusyId(null);
      }
    },
    [isHeldBackUpdate, mapControllerRef, t],
  );

  const addDirectory = useCallback(
    async (path: string, fromInput = true) => {
      if (getDeploymentPolicy()?.plugins?.sideload === false) return;
      const trimmed = path.trim();
      if (!trimmed) return;
      const submittedVersion = directoryDraftVersionRef.current;
      let resolvedPath = trimmed;
      let restartRequired = false;
      let sessionOnly = false;
      if (isTauri()) {
        try {
          const result = await invoke<
            string | { path: string; restartRequired?: boolean; sessionOnly?: boolean }
          >("authorize_external_plugin_directory", {
            path: trimmed,
          });
          if (typeof result === "string") {
            resolvedPath = result;
          } else {
            resolvedPath = result.path;
            restartRequired = Boolean(result.restartRequired);
            sessionOnly = Boolean(result.sessionOnly);
          }
        } catch (error: unknown) {
          if (!fromInput || directoryDraftVersionRef.current === submittedVersion) {
            setDirectoryError(error instanceof Error ? error.message : String(error));
          }
          return;
        }
      }
      const current = useDesktopSettingsStore.getState().desktopSettings;
      setDesktopSettings({
        ...current,
        additionalPluginDirectories: mergeStringLists(current.additionalPluginDirectories, [
          resolvedPath,
        ]),
      });
      if (restartRequired) {
        notify.info(t("managePlugins.directoryRestoredNextLaunch", { path: resolvedPath }), {
          dedupeKey: `plugin-dir-restored:${resolvedPath}`,
        });
      } else if (sessionOnly) {
        notify.warning(t("managePlugins.directorySessionOnly", { path: resolvedPath }), {
          dedupeKey: `plugin-dir-session-only:${resolvedPath}`,
        });
      }
      if (fromInput && directoryDraftVersionRef.current === submittedVersion) {
        setNewDirectory("");
        setDirectoryError(null);
      } else if (!fromInput) {
        setDirectoryError(null);
      }
    },
    [setDesktopSettings, t],
  );

  const removeDirectory = useCallback(
    (path: string) => {
      const current = useDesktopSettingsStore.getState().desktopSettings;
      setDesktopSettings({
        ...current,
        additionalPluginDirectories: current.additionalPluginDirectories.filter(
          (entry) => entry !== path,
        ),
      });
    },
    [setDesktopSettings],
  );

  const browseDirectory = useCallback(async () => {
    if (getDeploymentPolicy()?.plugins?.sideload === false) return;
    try {
      const path = await pickLocalPathWithFallback({ directory: true });
      if (path) await addDirectory(path, false);
    } catch (error) {
      setDirectoryError(
        error instanceof Error ? error.message : t("managePlugins.errorDirectoryPicker"),
      );
    }
  }, [addDirectory, t]);

  const installFromFile = useCallback(async () => {
    if (getDeploymentPolicy()?.plugins?.sideload === false) return;
    setInstallError(null);
    setInstallNotice(null);
    try {
      if (isTauri()) {
        // Desktop: pick a path and let the backend validate and copy the zip
        // into the app-data plugins directory (persisted via the startup scan).
        const path = await pickLocalPathWithFallback({
          filters: [{ name: "GeoLibre plugin", extensions: ["zip"] }],
        });
        if (!path) return;
        setInstalling(true);
        const id = await installPluginArchive(path, mapControllerRef);
        setInstallNotice(`Installed plugin "${id}".`);
        await refreshWebPlugins();
      } else {
        // Web: read the uploaded bytes, unpack and register client-side, and
        // persist the bundle in IndexedDB so it reloads on the next visit.
        const picked = await openLocalDataFileWithFallback({
          accept: ".zip",
          filters: [{ name: "GeoLibre plugin", extensions: ["zip"] }],
          readBinary: true,
        });
        if (!picked?.data) return;
        setInstalling(true);
        const id = await installPluginArchiveFromFile(
          picked.path,
          new Uint8Array(picked.data),
          mapControllerRef,
        );
        setInstallNotice(`Installed plugin "${id}".`);
        await refreshWebPlugins();
      }
    } catch (error) {
      setInstallError({
        message: error instanceof Error ? error.message : t("managePlugins.errorInstall"),
        ...policyDenialForError(error),
      });
    } finally {
      setInstalling(false);
    }
  }, [mapControllerRef, refreshWebPlugins, t]);

  const removeWebPlugin = useCallback(
    async (id: string) => {
      setInstallError(null);
      setInstallNotice(null);
      try {
        await uninstallPluginArchiveFromFile(id, mapControllerRef);
        await refreshWebPlugins();
      } catch (error) {
        setInstallError({
          message: error instanceof Error ? error.message : t("managePlugins.errorUninstall"),
          ...policyDenialForError(error),
        });
      }
    },
    [mapControllerRef, refreshWebPlugins, t],
  );

  const reloadArchivePlugin = useCallback(
    async (id: string) => {
      setInstallError(null);
      setInstallNotice(null);
      try {
        await reloadPluginArchiveFromFile(id, mapControllerRef);
        await refreshWebPlugins();
        setInstallNotice(t("managePlugins.reloadedArchive", { id }));
      } catch (error) {
        setInstallError({
          message: error instanceof Error ? error.message : t("managePlugins.errorUpdate"),
          ...policyDenialForError(error),
        });
      }
    },
    [mapControllerRef, refreshWebPlugins, t],
  );

  const addManifestUrl = useCallback(() => {
    if (getDeploymentPolicy()?.plugins?.sideload === false) return;
    const trimmed = newManifestUrl.trim();
    if (!trimmed) return;
    if (!isAllowedPluginManifestUrl(trimmed)) {
      setSettingsError("Manifest URLs must use HTTPS, or HTTP on localhost, 127.0.0.1, or [::1].");
      return;
    }
    installUrl(trimmed);
    setNewManifestUrl("");
    setSettingsError(null);
  }, [newManifestUrl, installUrl]);

  const registryEntries = registry.status === "ready" ? registry.entries : EMPTY_ENTRIES;
  // A registry entry whose id is already provided by GeoLibre (or by a bundled
  // drop-in) must not offer an Install button: the loader would reject it as an
  // id collision. Keep entries that were previously installed by URL visible
  // so users can remove that old installation after a plugin moves built-in.
  const entries = useMemo(
    () =>
      registryEntries.filter(
        (entry) =>
          evaluatePlugin(entry.id, "registry", policy).allowed &&
          (isInstalled(entry) || !loadedVersions.has(entry.id)),
      ),
    [isInstalled, loadedVersions, registryEntries, policy],
  );
  const installedCount = useMemo(() => entries.filter(isInstalled).length, [entries, isInstalled]);
  const upgradeableCount = useMemo(
    () => entries.filter(isUpgradeable).length,
    [entries, isUpgradeable],
  );

  const sectionItems: Array<{ id: ManageSection; label: string }> = [
    { id: "all", label: t("managePlugins.sectionAll", { total: entries.length }) },
    { id: "installed", label: t("managePlugins.sectionInstalled", { total: installedCount }) },
    {
      id: "not-installed",
      label: t("managePlugins.sectionNotInstalled", { total: entries.length - installedCount }),
    },
    {
      id: "upgradeable",
      label: t("managePlugins.sectionUpgradeable", { total: upgradeableCount }),
    },
    { id: "settings", label: t("managePlugins.sectionSettings") },
  ];

  const visibleEntries = useMemo(() => {
    const term = query.trim().toLowerCase();
    const matches = (entry: PluginRegistryEntry) =>
      !term ||
      [
        entry.name,
        // The card shows the localized name, so it must be searchable too.
        pluginDisplayName(t, entry),
        entry.id,
        entry.description,
        ...(entry.categories ?? []),
      ]
        .filter((field): field is string => Boolean(field))
        .some((field) => field.toLowerCase().includes(term));
    return (
      entries
        .filter((entry) => {
          if (!matches(entry)) return false;
          switch (section) {
            case "installed":
              return isInstalled(entry);
            case "not-installed":
              return !isInstalled(entry);
            case "upgradeable":
              return isUpgradeable(entry);
            default:
              return true;
          }
        })
        // Locale-aware, case-insensitive sort; plugin id breaks name ties.
        .sort(
          (a, b) =>
            a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) ||
            a.id.localeCompare(b.id),
        )
    );
  }, [entries, isInstalled, isUpgradeable, query, section, t]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[min(88vh,760px)] max-w-3xl"
        bodyClassName="overflow-hidden p-0"
      >
        <DialogHeader className="border-b px-6 pb-4 pt-6">
          <DialogTitle>{t("managePlugins.title")}</DialogTitle>
          <DialogDescription>
            <ManagePluginsTrans
              i18nKey="managePlugins.description"
              components={{
                registryLink: (
                  // eslint-disable-next-line jsx-a11y/control-has-associated-label -- react-i18next Trans injects localized link text
                  <a
                    href="https://plugins.geolibre.app"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-foreground underline underline-offset-2 hover:text-primary"
                    onClick={(event) => {
                      event.preventDefault();
                      void openExternalLink("https://plugins.geolibre.app");
                    }}
                  />
                ),
              }}
            />
          </DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 grid-cols-1 md:grid-cols-[12rem_1fr]">
          <nav className="flex gap-1 overflow-x-auto border-b p-3 md:flex-col md:overflow-x-visible md:border-b-0 md:border-e">
            {sectionItems.map((item) => (
              <Button
                key={item.id}
                className="justify-start whitespace-nowrap"
                size="sm"
                type="button"
                variant={section === item.id ? "secondary" : "ghost"}
                onClick={() => {
                  setSection(item.id);
                  setConfirmRemoveId(null);
                  setActionError(null);
                }}
              >
                {item.label}
              </Button>
            ))}
          </nav>
          <div className="min-h-0 space-y-3 overflow-y-auto p-6">
            {section === "settings" ? (
              <SettingsTab
                allowSideload={allowSideload}
                directories={desktopSettings.additionalPluginDirectories}
                manifestUrls={desktopSettings.pluginManifestUrls}
                newDirectory={newDirectory}
                newManifestUrl={newManifestUrl}
                directoryError={directoryError}
                error={settingsError}
                installing={installing}
                installError={installError}
                installNotice={installNotice}
                installedFromFile={webPlugins}
                trustRecords={trustRecords}
                onInstallFromFile={() => void installFromFile()}
                onReloadFromFile={(id) => void reloadArchivePlugin(id)}
                onUninstallFromFile={(id) => void removeWebPlugin(id)}
                onNewDirectoryChange={(value) => {
                  directoryDraftVersionRef.current += 1;
                  setNewDirectory(value);
                  setDirectoryError(null);
                }}
                onNewManifestUrlChange={(value) => {
                  setNewManifestUrl(value);
                  setSettingsError(null);
                }}
                onAddDirectory={() => void addDirectory(newDirectory)}
                onBrowseDirectory={() => void browseDirectory()}
                onRemoveDirectory={removeDirectory}
                onAddManifestUrl={addManifestUrl}
                onRemoveManifestUrl={uninstallUrl}
              />
            ) : (
              <>
                <div className="flex items-center justify-between gap-3">
                  <div className="relative flex-1">
                    <Search className="pointer-events-none absolute start-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      aria-label={t("managePlugins.searchAria")}
                      placeholder={t("managePlugins.searchPlaceholder")}
                      className="ps-8"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                    />
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={refresh}
                    disabled={registry.status === "loading"}
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${registry.status === "loading" ? "animate-spin" : ""}`}
                    />
                    {t("managePlugins.refresh")}
                  </Button>
                </div>

                {registry.status === "ready" && registry.signature.status === "verified" ? (
                  <p className="text-[11px] text-muted-foreground">
                    {t("managePlugins.registryVerified", { keyId: registry.signature.keyId })}
                  </p>
                ) : null}

                {registry.status === "loading" ? (
                  <div className="flex items-center gap-2 rounded-md border border-dashed p-4 text-sm text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t("managePlugins.loadingRegistry")}
                  </div>
                ) : null}

                {registry.status === "error" ? (
                  <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <div className="space-y-2">
                      <p>{registry.message}</p>
                      <Button type="button" size="sm" variant="outline" onClick={refresh}>
                        <RefreshCw className="h-3.5 w-3.5" />
                        {t("common.retry")}
                      </Button>
                    </div>
                  </div>
                ) : null}

                {registry.status === "ready" && visibleEntries.length === 0 ? (
                  <div className="flex flex-col items-center gap-2 rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
                    <Package className="h-5 w-5" />
                    {entries.length === 0
                      ? t("managePlugins.registryEmpty")
                      : t("managePlugins.noPluginsHere")}
                  </div>
                ) : null}

                {registry.status === "ready" &&
                  visibleEntries.map((entry) => {
                    const installed = isInstalled(entry);
                    const appVersionCompatible = satisfiesMinVersion(
                      APP_VERSION,
                      entry.minGeoLibreVersion,
                    );
                    const apiCompatibility = checkPluginApiCompatibility(
                      entry,
                      resolveHostPluginApiVersion(),
                    );
                    const compatible = appVersionCompatible && apiCompatibility.compatible;
                    const updateAvailable = isUpgradeable(entry);
                    const loadPending = isLoadPending(entry);
                    const heldBackUpdate = isHeldBackUpdate(entry);
                    const blocker = registryEntryBlocker(entry, policy);
                    // A release the registry announces is an update, not a failure.
                    const loadIssue = heldBackUpdate
                      ? undefined
                      : externalLoadIssues.get(entry.manifestUrl);
                    // One resolution per card: the visible title and every
                    // accessible label must announce the same string, or a
                    // screen reader reads the plugin's English name over a
                    // localized title.
                    const displayName = pluginDisplayName(t, entry);
                    return (
                      <div
                        key={entry.id}
                        className="flex items-start justify-between gap-3 rounded-md border p-3"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium">{displayName}</span>
                            <span className="shrink-0 text-xs text-muted-foreground">
                              {heldBackUpdate && heldBack.get(entry.manifestUrl)?.pinnedVersion
                                ? `v${heldBack.get(entry.manifestUrl)?.pinnedVersion} → v${entry.version}`
                                : `v${entry.version}`}
                            </span>
                            {entry.homepage ? (
                              <a
                                href={entry.homepage}
                                target="_blank"
                                rel="noreferrer"
                                className="shrink-0 text-muted-foreground hover:text-foreground"
                                aria-label={t("managePlugins.openHomepageAria", {
                                  name: displayName,
                                })}
                                onClick={(event) => {
                                  event.preventDefault();
                                  if (entry.homepage) {
                                    void openExternalLink(entry.homepage);
                                  }
                                }}
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                              </a>
                            ) : null}
                          </div>
                          {entry.description ? (
                            <p className="text-xs text-muted-foreground">{entry.description}</p>
                          ) : null}
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                            {entry.author ? (
                              <span>{t("managePlugins.byAuthor", { author: entry.author })}</span>
                            ) : null}
                            {(entry.categories ?? []).map((category) => (
                              <span key={category} className="rounded-full border px-1.5 py-0.5">
                                {category}
                              </span>
                            ))}
                            <PluginTrustBadges
                              record={trustRecords.get(entry.id)}
                              predictedTrust={registryEntryTrustLevel(entry)}
                            />
                            {updateAvailable ? (
                              <span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-amber-600 dark:text-amber-400">
                                {t("managePlugins.updateAvailable")}
                              </span>
                            ) : null}
                            {!appVersionCompatible ? (
                              <span className="text-destructive">
                                {t("managePlugins.requiresVersion", {
                                  version: entry.minGeoLibreVersion,
                                })}
                              </span>
                            ) : null}
                            {!apiCompatibility.compatible ? (
                              <span className="text-destructive">
                                {apiCompatibility.reason === "invalid-declaration"
                                  ? t("managePlugins.apiVersionInvalid", {
                                      name: displayName,
                                      required: apiCompatibility.declaredApiVersion,
                                      host: apiCompatibility.hostApiVersion,
                                    })
                                  : t("managePlugins.apiIncompatible", {
                                      name: displayName,
                                      required: apiCompatibility.declaredApiVersion,
                                      host: apiCompatibility.hostApiVersion,
                                    })}
                              </span>
                            ) : null}
                            {blocker ? (
                              <span className="text-destructive">
                                {t(
                                  blocker === "unpinned"
                                    ? "managePlugins.unpinnedEntry"
                                    : "managePlugins.unsignedEntry",
                                )}
                              </span>
                            ) : entry.publisherSignature === "verified" ? (
                              <span className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-400">
                                {t("managePlugins.publisherVerified")}
                              </span>
                            ) : null}
                          </div>
                          {actionError?.id === entry.id ? (
                            <p className="text-[11px] text-destructive">
                              {actionError.policyDenial
                                ? pluginPolicyDenialMessage(actionError.policyDenial, t)
                                : actionError.message}
                            </p>
                          ) : null}
                          {installed && loadIssue ? (
                            <p className="text-[11px] text-destructive">
                              {t("managePlugins.failedToLoad", {
                                message: renderPolicyError(loadIssue, t),
                              })}
                            </p>
                          ) : null}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {!installed ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={!compatible || blocker !== null}
                              aria-label={t("managePlugins.installAria", { name: displayName })}
                              onClick={() => installUrl(entry.manifestUrl, entry)}
                            >
                              <Download className="h-3.5 w-3.5" />
                              {t("managePlugins.install")}
                            </Button>
                          ) : confirmRemoveId === entry.id ? (
                            <>
                              <span className="text-xs text-muted-foreground">
                                {t("managePlugins.removeConfirm")}
                              </span>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="text-destructive"
                                aria-label={t("managePlugins.confirmUninstallAria", {
                                  name: displayName,
                                })}
                                onClick={() => {
                                  uninstallUrl(entry.manifestUrl);
                                  setConfirmRemoveId(null);
                                }}
                              >
                                {t("managePlugins.uninstall")}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => setConfirmRemoveId(null)}
                              >
                                {t("common.cancel")}
                              </Button>
                            </>
                          ) : (
                            <>
                              {updateAvailable ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  // Prevent updating into a release incompatible with this app or plugin API version.
                                  disabled={busyId === entry.id || !compatible || blocker !== null}
                                  aria-label={t("managePlugins.updateAria", { name: displayName })}
                                  onClick={() => void handleUpgrade(entry)}
                                >
                                  {busyId === entry.id ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  ) : (
                                    <ArrowUpCircle className="h-3.5 w-3.5" />
                                  )}
                                  {t("managePlugins.update")}
                                </Button>
                              ) : null}
                              {loadIssue ? (
                                <span
                                  title={renderPolicyError(loadIssue, t)}
                                  className="flex items-center gap-1 text-xs text-destructive"
                                >
                                  <AlertTriangle className="h-3.5 w-3.5" />
                                  {t("managePlugins.failed")}
                                </span>
                              ) : heldBackUpdate ? null : loadPending ? (
                                <span className="flex items-center gap-1 text-xs text-muted-foreground">
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  {t("managePlugins.loading")}
                                </span>
                              ) : (
                                <span className="flex items-center gap-1 text-xs text-emerald-600 dark:text-emerald-400">
                                  <Check className="h-3.5 w-3.5" />
                                  {t("managePlugins.installed")}
                                </span>
                              )}
                              <Button
                                type="button"
                                size="icon"
                                variant="ghost"
                                className="h-8 w-8"
                                disabled={busyId === entry.id}
                                aria-label={t("managePlugins.uninstallAria", { name: displayName })}
                                onClick={() => {
                                  setActionError(null);
                                  setConfirmRemoveId(entry.id);
                                }}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
              </>
            )}
          </div>
        </div>
        <div className="flex justify-end border-t px-6 py-4">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t("common.close")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

interface SettingsTabProps {
  allowSideload: boolean;
  directories: string[];
  manifestUrls: string[];
  newDirectory: string;
  newManifestUrl: string;
  directoryError: string | null;
  error: string | null;
  installing: boolean;
  installError: PolicyErrorState | null;
  installNotice: string | null;
  installedFromFile: InstalledWebPlugin[];
  trustRecords: ReadonlyMap<string, PluginTrustRecord>;
  onInstallFromFile: () => void;
  onReloadFromFile: (id: string) => void;
  onUninstallFromFile: (id: string) => void;
  onNewDirectoryChange: (value: string) => void;
  onNewManifestUrlChange: (value: string) => void;
  onAddDirectory: () => void;
  onBrowseDirectory: () => void;
  onRemoveDirectory: (path: string) => void;
  onAddManifestUrl: () => void;
  onRemoveManifestUrl: (url: string) => void;
}

function SettingsTab({
  allowSideload,
  directories,
  manifestUrls,
  newDirectory,
  newManifestUrl,
  directoryError,
  error,
  installing,
  installError,
  installNotice,
  installedFromFile,
  trustRecords,
  onInstallFromFile,
  onReloadFromFile,
  onUninstallFromFile,
  onNewDirectoryChange,
  onNewManifestUrlChange,
  onAddDirectory,
  onBrowseDirectory,
  onRemoveDirectory,
  onAddManifestUrl,
  onRemoveManifestUrl,
}: SettingsTabProps) {
  const { t } = useTranslation();
  return (
    <div className="space-y-5">
      {allowSideload ? (
        <div className="rounded-md border bg-muted/40 p-3 text-xs text-muted-foreground">
          {t("managePlugins.settingsIntro")}
        </div>
      ) : null}

      {allowSideload || installedFromFile.length > 0 ? (
        <div className="space-y-3">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t("managePlugins.installFromFile")}
          </h4>
          {allowSideload ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="shrink-0"
                disabled={installing}
                onClick={onInstallFromFile}
              >
                {installing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Upload className="h-3.5 w-3.5" />
                )}
                {t("managePlugins.chooseZip")}
              </Button>
              <p className="text-xs text-muted-foreground">
                {isTauri()
                  ? t("managePlugins.installFromFileHintDesktop")
                  : t("managePlugins.installFromFileHintWeb")}
              </p>
            </div>
          ) : null}
          {installError ? (
            <p className="text-xs text-destructive">{renderPolicyError(installError, t)}</p>
          ) : null}
          {installNotice ? (
            <p className="text-xs text-emerald-600 dark:text-emerald-400">{installNotice}</p>
          ) : null}
          {installedFromFile.length > 0 ? (
            <div className="space-y-2">
              {installedFromFile.map((plugin) => (
                <div key={plugin.id} className="flex items-center gap-2 rounded-md border p-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-xs font-medium">
                        {pluginDisplayName(t, plugin)}
                      </span>
                      <span className="shrink-0 text-[11px] text-muted-foreground">
                        v{plugin.version}
                      </span>
                    </div>
                    <span className="truncate text-[11px] text-muted-foreground">
                      {plugin.archiveName}
                    </span>
                    {trustRecords.has(plugin.id) ? (
                      <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px]">
                        <PluginTrustBadges record={trustRecords.get(plugin.id)} />
                      </div>
                    ) : null}
                    {plugin.capabilities?.length ? (
                      <div
                        className="mt-1 flex flex-wrap gap-1"
                        title={t("managePlugins.capabilitiesAdvisory")}
                      >
                        {plugin.capabilities.map((cap) => (
                          <span
                            key={cap}
                            className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                          >
                            {cap}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-8 w-8 shrink-0"
                    title={t("managePlugins.reloadArchiveAria", {
                      name: pluginDisplayName(t, plugin),
                    })}
                    aria-label={t("managePlugins.reloadArchiveAria", {
                      name: pluginDisplayName(t, plugin),
                    })}
                    onClick={() => onReloadFromFile(plugin.id)}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-8 w-8 shrink-0"
                    aria-label={t("managePlugins.uninstallAria", {
                      name: pluginDisplayName(t, plugin),
                    })}
                    onClick={() => onUninstallFromFile(plugin.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {allowSideload || directories.length > 0 ? (
        <div className="space-y-3">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t("managePlugins.localDirectories")}
          </h4>
          {allowSideload ? (
            <div className="flex items-center gap-2">
              <Input
                aria-label={t("managePlugins.directoryAria")}
                placeholder="/path/to/geolibre-plugin"
                value={newDirectory}
                onChange={(event) => onNewDirectoryChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") onAddDirectory();
                }}
              />
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-8 w-8 shrink-0"
                aria-label={t("managePlugins.browseDirectoryAria")}
                onClick={onBrowseDirectory}
              >
                <FolderOpen className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="shrink-0"
                onClick={onAddDirectory}
              >
                <Plus className="h-3.5 w-3.5" />
                {t("common.add")}
              </Button>
            </div>
          ) : null}
          {directoryError ? <p className="text-xs text-destructive">{directoryError}</p> : null}
          {directories.length === 0 ? (
            <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
              {t("managePlugins.noDirectories")}
            </div>
          ) : (
            <div className="space-y-2">
              {directories.map((directory) => (
                <div key={directory} className="flex items-center gap-2 rounded-md border p-2">
                  <span className="min-w-0 flex-1 truncate text-xs">{directory}</span>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-8 w-8 shrink-0"
                    aria-label={t("managePlugins.removeAria", {
                      name: directory,
                    })}
                    onClick={() => onRemoveDirectory(directory)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {allowSideload || manifestUrls.length > 0 ? (
        <div className="space-y-3">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t("managePlugins.manifestUrls")}
          </h4>
          {allowSideload ? (
            <div className="flex items-center gap-2">
              <Input
                aria-label={t("managePlugins.manifestUrlAria")}
                placeholder="https://example.com/plugin/plugin.json"
                value={newManifestUrl}
                onChange={(event) => onNewManifestUrlChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") onAddManifestUrl();
                }}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="shrink-0"
                onClick={onAddManifestUrl}
              >
                <Plus className="h-3.5 w-3.5" />
                {t("common.add")}
              </Button>
            </div>
          ) : null}
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
          {manifestUrls.length === 0 ? (
            <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
              {t("managePlugins.noManifestUrls")}
            </div>
          ) : (
            <div className="space-y-2">
              {manifestUrls.map((url) => (
                <div key={url} className="flex items-center gap-2 rounded-md border p-2">
                  <span className="min-w-0 flex-1 truncate text-xs">{url}</span>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    className="h-8 w-8 shrink-0"
                    aria-label={t("managePlugins.removeAria", { name: url })}
                    onClick={() => onRemoveManifestUrl(url)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

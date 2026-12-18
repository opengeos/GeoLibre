/**
 * Coordinates browser-only session credential storage mode (issue #4183).
 *
 * Desktop/Tauri builds keep using the OS credential store and ignore this
 * module. In browser builds, switching to `"session"` mode holds every
 * supported service credential strictly in memory, removes previously
 * persisted copies from `localStorage` and `sessionStorage`, and clears
 * in-memory credentials when the page session ends (`pagehide`).
 */
import { isSecretEnvironmentVariable, useAppStore } from "@geolibre/core";
import {
  flushDesktopSettingsToBrowserStorage,
  scrubDesktopSettingsSecretsFromStorage,
  useDesktopSettingsStore,
} from "../hooks/useDesktopSettings";
import {
  CREDENTIAL_STORAGE_MODE_CHANGED_EVENT,
  SESSION_CREDENTIALS_CLEARED_EVENT,
  credentialStorageLocation,
  persistBrowserCredentialStorageModePreference,
  readRawBrowserCredentialStorageModeFromStorage,
  setBrowserCredentialFlushFailed,
  setBrowserCredentialStorageModePersistError,
  setBrowserCredentialStoragePurgeFailed,
  syncBrowserCredentialStorageModeFromStorage,
  useBrowserCredentialStorageMode,
  type BrowserCredentialStorageMode,
} from "./credential-store";
import {
  isSecretAssistantField,
  stripDesktopSettingsSecretsForSession,
} from "./desktop-settings-secrets";
import { isTauri } from "./is-tauri";
import {
  clearSessionNtripPassword,
  flushSessionNtripPasswordToBrowserStorage,
  purgeBrowserNtripPasswordFromStorage,
  snapshotBrowserNtripPasswordToMemory,
} from "./ntrip";
import {
  clearSessionPluginCredentials,
  flushSessionPluginCredentialsToBrowserStorage,
  purgeBrowserPluginCredentialsFromStorage,
  snapshotBrowserPluginCredentialsToMemory,
  usePluginCredentialRevision,
} from "./plugin-credentials";
import {
  clearSessionProjectCredentials,
  flushSessionProjectCredentialsToBrowserStorage,
  purgeBrowserProjectCredentialsFromStorage,
  snapshotBrowserProjectCredentialsToMemory,
  useProjectCredentialStore,
} from "./project-credentials";
import { clearS3SignerCaches } from "./s3-signer";
import { setKeychainMssqlSecrets } from "./saved-mssql-connections";
import {
  clearSessionPostgresConnections,
  flushSessionPostgresConnectionsToBrowserStorage,
  POSTGRES_CONNECTIONS_CHANGED_EVENT,
  purgeBrowserPostgresConnectionsFromStorage,
  snapshotBrowserPostgresConnectionsToMemory,
} from "./saved-postgres-connections";
import {
  clearSessionShareAuth,
  flushSessionShareSessionsToStorage,
  purgeBrowserShareSessionsFromStorage,
  snapshotBrowserShareSessionsToMemory,
} from "./share-oauth";
import { BROWSER_CREDENTIAL_STORAGE_MODE_KEY } from "./storage-keys";

export interface SwitchBrowserCredentialStorageResult {
  mode: BrowserCredentialStorageMode;
  /** True when at least one previously stored browser credential entry could not be removed. */
  storageCleanupFailed: boolean;
  /** True when the non-secret mode preference itself could not be saved to localStorage. */
  modePersistFailed: boolean;
}

/**
 * Tracks whether this tab has completed its per-tab session handoff (snapshot
 * and purge of tab-local `sessionStorage` and shared `localStorage`) separately
 * from the cached mode value, so an early mode read never skips cleanup.
 */
let sessionHandoffCompleted = false;

function dispatchWindowEvent(type: string): void {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new Event(type));
  }
}

function purgeAllPersistedBrowserCredentials(): boolean {
  const results = [
    scrubDesktopSettingsSecretsFromStorage(),
    purgeBrowserProjectCredentialsFromStorage(),
    purgeBrowserPluginCredentialsFromStorage(),
    purgeBrowserPostgresConnectionsFromStorage(),
    purgeBrowserShareSessionsFromStorage(),
    purgeBrowserNtripPasswordFromStorage(),
  ];
  return results.every(Boolean);
}

function flushAllSessionCredentialsToBrowserStorage(options?: {
  onlyExplicitSessionWrites?: boolean;
}): void {
  const onlyExplicit = options?.onlyExplicitSessionWrites === true;
  if (!onlyExplicit) {
    setBrowserCredentialFlushFailed("settings", !flushDesktopSettingsToBrowserStorage());
  }
  setBrowserCredentialFlushFailed(
    "project",
    !flushSessionProjectCredentialsToBrowserStorage(options),
  );
  setBrowserCredentialFlushFailed(
    "plugin",
    !flushSessionPluginCredentialsToBrowserStorage(options),
  );
  setBrowserCredentialFlushFailed(
    "postgres",
    !flushSessionPostgresConnectionsToBrowserStorage(options),
  );
  setBrowserCredentialFlushFailed("share", !flushSessionShareSessionsToStorage());
  setBrowserCredentialFlushFailed("ntrip", !flushSessionNtripPasswordToBrowserStorage(options));
}

/**
 * Switches the browser credential storage mode app-wide.
 *
 * - Switching to `"session"` snapshots active credentials into memory and
 *   persists the non-secret `"session"` preference first. Only after the
 *   preference is durably stored does it purge previously saved credentials
 *   from `localStorage` and `sessionStorage`; if persisting the preference
 *   fails, credentials stay in memory for this session without deleting stored
 *   entries, and `modePersistFailed` is surfaced in Settings.
 * - Switching back to `"browser"` persists the `"browser"` preference first.
 *   If persisting fails, the tab stays in `"session"` mode with credentials in
 *   memory and surfaces the failure in Settings instead of writing secrets that
 *   the next startup would purge.
 */
export function switchBrowserCredentialStorageMode(
  nextMode: BrowserCredentialStorageMode,
): SwitchBrowserCredentialStorageResult {
  if (isTauri()) {
    return { mode: "browser", storageCleanupFailed: false, modePersistFailed: false };
  }

  if (nextMode === "session") {
    // Capture currently persisted values into memory before updating mode or
    // purging browser storage so the active page session continues uninterrupted.
    snapshotBrowserProjectCredentialsToMemory();
    snapshotBrowserPluginCredentialsToMemory();
    snapshotBrowserPostgresConnectionsToMemory();
    snapshotBrowserShareSessionsToMemory();
    snapshotBrowserNtripPasswordToMemory();

    // Persist the mode preference before purging so any cross-tab storage
    // events fired by the purge already observe `"session"`, and never purge
    // stored credentials if the preference itself cannot be recorded durably.
    const modePersisted = persistBrowserCredentialStorageModePreference("session");
    useBrowserCredentialStorageMode.setState({
      mode: "session",
      modePersistError: modePersisted ? null : "session",
      modePersistFailed: !modePersisted,
      failedFlushStores: {},
      flushFailed: false,
    });

    if (!modePersisted) {
      sessionHandoffCompleted = true;
      setBrowserCredentialStoragePurgeFailed(false);
      usePluginCredentialRevision.setState((state) => ({ revision: state.revision + 1 }));
      dispatchWindowEvent(POSTGRES_CONNECTIONS_CHANGED_EVENT);
      dispatchWindowEvent(CREDENTIAL_STORAGE_MODE_CHANGED_EVENT);
      return { mode: "session", storageCleanupFailed: false, modePersistFailed: true };
    }

    const allRemoved = purgeAllPersistedBrowserCredentials();
    const storageCleanupFailed = !allRemoved;
    sessionHandoffCompleted = allRemoved;
    setBrowserCredentialStoragePurgeFailed(storageCleanupFailed);

    usePluginCredentialRevision.setState((state) => ({ revision: state.revision + 1 }));
    dispatchWindowEvent(POSTGRES_CONNECTIONS_CHANGED_EVENT);
    dispatchWindowEvent(CREDENTIAL_STORAGE_MODE_CHANGED_EVENT);
    return { mode: "session", storageCleanupFailed, modePersistFailed: false };
  }

  // Persist `"browser"` BEFORE switching store state or flushing credentials:
  // if the preference write fails, keep everything in session memory so next
  // startup does not still see `"session"` and purge freshly flushed secrets.
  const modePersisted = persistBrowserCredentialStorageModePreference("browser");
  if (!modePersisted) {
    setBrowserCredentialStorageModePersistError("browser");
    return {
      mode: useBrowserCredentialStorageMode.getState().mode,
      storageCleanupFailed: false,
      modePersistFailed: true,
    };
  }

  sessionHandoffCompleted = false;
  useBrowserCredentialStorageMode.setState({
    mode: "browser",
    purgeFailed: false,
    modePersistFailed: false,
    modePersistError: null,
    failedFlushStores: {},
    flushFailed: false,
  });
  flushAllSessionCredentialsToBrowserStorage();
  dispatchWindowEvent(CREDENTIAL_STORAGE_MODE_CHANGED_EVENT);
  return { mode: "browser", storageCleanupFailed: false, modePersistFailed: false };
}

/**
 * Removes any leftover browser-persisted credentials on startup when
 * session-only mode is already enabled, without hydrating them into memory.
 */
export function purgePersistedBrowserCredentialsOnStartup(): boolean {
  if (isTauri() || credentialStorageLocation() !== "session") return true;
  const allRemoved = purgeAllPersistedBrowserCredentials();
  sessionHandoffCompleted = allRemoved;
  setBrowserCredentialStoragePurgeFailed(!allRemoved);
  return allRemoved;
}

/**
 * Clears every in-memory service credential when a session-only browser page
 * ends (`pagehide`), including pages that enter bfcache. Non-secret runtime
 * environment variables are preserved in `window.__GEOLIBRE_RUNTIME_ENV__` so
 * a page restored from bfcache keeps its non-secret configuration intact.
 */
export function clearSessionOnlyCredentials(): void {
  if (isTauri() || credentialStorageLocation() !== "session") return;

  const { desktopSettings, setDesktopSettings } = useDesktopSettingsStore.getState();
  const { preferences } = useAppStore.getState();
  const projectCredentialValues = useProjectCredentialStore.getState().values;

  const secretRuntimeEnvKeys = new Set<string>([
    "VITE_GEOCODER_API_KEY",
    "VITE_CESIUM_TOKEN",
    "VITE_MAPBOX_ACCESS_TOKEN",
    "VITE_ARCGIS_API_KEY",
    "VITE_PROTOMAPS_API_KEY",
  ]);
  for (const profile of desktopSettings.aiProfiles) {
    for (const key of Object.keys(profile.fieldValues)) {
      const trimmed = key.trim();
      if (trimmed && isSecretAssistantField(profile.provider, trimmed)) {
        secretRuntimeEnvKeys.add(trimmed);
      }
    }
  }
  for (const variable of preferences.environmentVariables) {
    const trimmed = variable.key.trim();
    if (trimmed && isSecretEnvironmentVariable(variable)) {
      secretRuntimeEnvKeys.add(trimmed);
    }
  }
  for (const account of Object.keys(projectCredentialValues)) {
    if (account.startsWith("project.env.")) {
      const name = account.slice("project.env.".length).trim();
      if (name) secretRuntimeEnvKeys.add(name);
    }
  }

  setDesktopSettings(stripDesktopSettingsSecretsForSession(desktopSettings));

  clearSessionProjectCredentials();

  const hasInlineGeoKeys = Object.keys(preferences.geocoding.apiKeys).length > 0;
  const hasSecretEnvValues = preferences.environmentVariables.some(
    (variable) => isSecretEnvironmentVariable(variable) && variable.value !== "",
  );
  if (hasInlineGeoKeys || hasSecretEnvValues) {
    useAppStore.setState({
      preferences: {
        ...preferences,
        geocoding: hasInlineGeoKeys
          ? { ...preferences.geocoding, apiKeys: {} }
          : preferences.geocoding,
        environmentVariables: hasSecretEnvValues
          ? preferences.environmentVariables.map((variable) =>
              isSecretEnvironmentVariable(variable) && variable.value !== ""
                ? { ...variable, value: "" }
                : variable,
            )
          : preferences.environmentVariables,
      },
    });
  }

  clearSessionPluginCredentials();
  clearSessionPostgresConnections();
  setKeychainMssqlSecrets({});
  clearSessionShareAuth();
  // Also purge any un-adopted Share sessionStorage entries in this tab so a
  // delayed storage event after bfcache restore cannot snapshot them back.
  purgeBrowserShareSessionsFromStorage();
  clearSessionNtripPassword();
  clearS3SignerCaches();

  if (typeof window !== "undefined") {
    const runtimeWindow = window as Window & {
      __GEOLIBRE_RUNTIME_ENV__?: Record<string, string>;
    };
    const existingEnv = runtimeWindow.__GEOLIBRE_RUNTIME_ENV__;
    if (existingEnv && typeof existingEnv === "object") {
      const filteredEnv: Record<string, string> = {};
      let removedAny = false;
      for (const [key, value] of Object.entries(existingEnv)) {
        if (secretRuntimeEnvKeys.has(key)) {
          removedAny = true;
        } else {
          filteredEnv[key] = value;
        }
      }
      if (removedAny) {
        runtimeWindow.__GEOLIBRE_RUNTIME_ENV__ = filteredEnv;
      }
    }
  }

  // Notify mounted dialogs (e.g. open Settings drafts) and panels (e.g. Hugging
  // Face upload view) so bfcache restores cannot reuse or save cleared tokens.
  dispatchWindowEvent(SESSION_CREDENTIALS_CLEARED_EVENT);
}

let activeLifecycleDisposer: (() => void) | null = null;

/** Tears down any installed lifecycle listeners (used by unit tests). */
export function disposeSessionOnlyUnloadCleanup(): void {
  activeLifecycleDisposer?.();
  activeLifecycleDisposer = null;
  sessionHandoffCompleted = false;
}

/**
 * Installs page-session-end cleanup (`pagehide`) and cross-tab mode
 * synchronization (`storage`) for browser builds. Avoids `unload` listeners,
 * which Chromium blocks under Permissions-Policy and which disqualify bfcache.
 * Idempotent; returns a disposer primarily for unit tests.
 */
export function installSessionOnlyUnloadCleanup(): () => void {
  if (
    activeLifecycleDisposer !== null ||
    isTauri() ||
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {};
  }

  const handleSessionEnd = () => {
    if (credentialStorageLocation() === "session") {
      clearSessionOnlyCredentials();
    }
  };

  const handleStorage = (event: StorageEvent) => {
    // Ignore `event.key === null` (`localStorage.clear()`) and unrelated keys:
    // clearing browser storage in another tab must never revert a session-only
    // tab to persistent mode or flush its in-memory secrets into localStorage.
    if (event.key !== BROWSER_CREDENTIAL_STORAGE_MODE_KEY) return;
    const raw = readRawBrowserCredentialStorageModeFromStorage();
    // If another tab deleted the preference key (`raw === null`), keep
    // session-only mode active for this tab rather than reverting to `"browser"`.
    if (raw === null) return;

    const previousStoreMode = useBrowserCredentialStorageMode.getState().mode;
    const next = syncBrowserCredentialStorageModeFromStorage();

    if (next === "session") {
      if (!sessionHandoffCompleted || previousStoreMode !== "session") {
        // Preserve per-tab continuity from pre-purge mirrors and tab-local
        // sessionStorage, then purge this tab's sessionStorage and repeat
        // shared localStorage cleanup in case a sibling wrote before fencing.
        snapshotBrowserProjectCredentialsToMemory();
        snapshotBrowserPluginCredentialsToMemory();
        snapshotBrowserPostgresConnectionsToMemory();
        snapshotBrowserShareSessionsToMemory();
        snapshotBrowserNtripPasswordToMemory();
        const allPurged = purgeAllPersistedBrowserCredentials();
        sessionHandoffCompleted = allPurged;
        setBrowserCredentialStoragePurgeFailed(!allPurged);
        usePluginCredentialRevision.setState((state) => ({ revision: state.revision + 1 }));
        dispatchWindowEvent(POSTGRES_CONNECTIONS_CHANGED_EVENT);
        dispatchWindowEvent(CREDENTIAL_STORAGE_MODE_CHANGED_EVENT);
      }
    } else if (next === "browser" && previousStoreMode !== "browser") {
      sessionHandoffCompleted = false;
      if (raw === "browser") {
        // Flush only explicit session edits made in this tab so connections or
        // tokens forgotten by another tab after switching back are not resurrected.
        flushAllSessionCredentialsToBrowserStorage({ onlyExplicitSessionWrites: true });
      }
      usePluginCredentialRevision.setState((state) => ({ revision: state.revision + 1 }));
      dispatchWindowEvent(CREDENTIAL_STORAGE_MODE_CHANGED_EVENT);
    }
  };

  window.addEventListener("pagehide", handleSessionEnd);
  window.addEventListener("storage", handleStorage);

  const dispose = () => {
    if (activeLifecycleDisposer === dispose) {
      activeLifecycleDisposer = null;
    }
    sessionHandoffCompleted = false;
    if (typeof window.removeEventListener === "function") {
      window.removeEventListener("pagehide", handleSessionEnd);
      window.removeEventListener("storage", handleStorage);
    }
  };
  activeLifecycleDisposer = dispose;
  return dispose;
}

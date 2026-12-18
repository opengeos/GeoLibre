/**
 * Coordinates browser-only session credential storage mode (issue #4183).
 *
 * Desktop/Tauri builds keep using the OS credential store and ignore this
 * module. In browser builds, switching to `"session"` mode holds every
 * supported service credential strictly in memory, removes previously
 * persisted copies from `localStorage` and `sessionStorage`, and clears
 * in-memory credentials when the page session ends (`pagehide` / `unload`).
 */
import { isSecretEnvironmentVariable, useAppStore } from "@geolibre/core";
import {
  flushDesktopSettingsToBrowserStorage,
  scrubDesktopSettingsSecretsFromStorage,
  useDesktopSettingsStore,
} from "../hooks/useDesktopSettings";
import {
  credentialStorageLocation,
  setBrowserCredentialStoragePurgeFailed,
  setStoredBrowserCredentialStorageMode,
  syncBrowserCredentialStorageModeFromStorage,
  type BrowserCredentialStorageMode,
} from "./credential-store";
import { stripDesktopSettingsSecretsForSession } from "./desktop-settings-secrets";
import { isTauri } from "./is-tauri";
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
  hydrateBrowserProjectCredentials,
  purgeBrowserProjectCredentialsFromStorage,
  snapshotBrowserProjectCredentialsToMemory,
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
}

function purgeAllPersistedBrowserCredentials(): boolean {
  const results = [
    scrubDesktopSettingsSecretsFromStorage(),
    purgeBrowserProjectCredentialsFromStorage(),
    purgeBrowserPluginCredentialsFromStorage(),
    purgeBrowserPostgresConnectionsFromStorage(),
    purgeBrowserShareSessionsFromStorage(),
  ];
  return results.every(Boolean);
}

/**
 * Switches the browser credential storage mode app-wide.
 *
 * - Switching to `"session"` keeps active credentials in memory for the
 *   current page session, writes the non-secret mode preference, and removes
 *   previously saved credentials from `localStorage` and `sessionStorage`.
 * - Switching back to `"browser"` persists the mode preference and flushes
 *   current in-memory credentials back to browser storage.
 */
export function switchBrowserCredentialStorageMode(
  nextMode: BrowserCredentialStorageMode,
): SwitchBrowserCredentialStorageResult {
  if (isTauri()) {
    return { mode: "browser", storageCleanupFailed: false };
  }

  if (nextMode === "session") {
    // Capture currently persisted values into memory before removing them from
    // browser storage so the active page session continues uninterrupted.
    snapshotBrowserProjectCredentialsToMemory();
    snapshotBrowserPluginCredentialsToMemory();
    snapshotBrowserPostgresConnectionsToMemory();
    snapshotBrowserShareSessionsToMemory();

    // Persist the mode preference first so any cross-tab storage events fired
    // by the purge below already observe `"session"`.
    setStoredBrowserCredentialStorageMode("session");
    const allRemoved = purgeAllPersistedBrowserCredentials();
    const storageCleanupFailed = !allRemoved;
    setBrowserCredentialStoragePurgeFailed(storageCleanupFailed);

    usePluginCredentialRevision.setState((state) => ({ revision: state.revision + 1 }));
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new Event(POSTGRES_CONNECTIONS_CHANGED_EVENT));
    }
    return { mode: "session", storageCleanupFailed };
  }

  setStoredBrowserCredentialStorageMode("browser");
  flushDesktopSettingsToBrowserStorage();
  flushSessionProjectCredentialsToBrowserStorage();
  flushSessionPluginCredentialsToBrowserStorage();
  flushSessionPostgresConnectionsToBrowserStorage();
  flushSessionShareSessionsToStorage();
  return { mode: "browser", storageCleanupFailed: false };
}

/**
 * Removes any leftover browser-persisted credentials on startup when
 * session-only mode is already enabled, without hydrating them into memory.
 */
export function purgePersistedBrowserCredentialsOnStartup(): boolean {
  if (isTauri() || credentialStorageLocation() !== "session") return true;
  const allRemoved = purgeAllPersistedBrowserCredentials();
  setBrowserCredentialStoragePurgeFailed(!allRemoved);
  return allRemoved;
}

/**
 * Clears every in-memory service credential when a session-only browser page
 * ends (`pagehide` / `unload`), including pages that enter bfcache.
 */
export function clearSessionOnlyCredentials(): void {
  if (isTauri() || credentialStorageLocation() !== "session") return;

  const { desktopSettings, setDesktopSettings } = useDesktopSettingsStore.getState();
  setDesktopSettings(stripDesktopSettingsSecretsForSession(desktopSettings));

  clearSessionProjectCredentials();

  const { preferences } = useAppStore.getState();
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
  clearS3SignerCaches();

  if (typeof window !== "undefined") {
    delete (window as Window & { __GEOLIBRE_RUNTIME_ENV__?: Record<string, string> })
      .__GEOLIBRE_RUNTIME_ENV__;
  }
}

let lifecycleListenersInstalled = false;

/**
 * Installs page-session-end cleanup (`pagehide` / `unload`) and cross-tab mode
 * synchronization (`storage`) for browser builds. Idempotent; returns a
 * disposer primarily for unit tests.
 */
export function installSessionOnlyUnloadCleanup(): () => void {
  if (
    lifecycleListenersInstalled ||
    isTauri() ||
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return () => {};
  }
  lifecycleListenersInstalled = true;

  const handleSessionEnd = () => {
    if (credentialStorageLocation() === "session") {
      clearSessionOnlyCredentials();
    }
  };

  const handleStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== BROWSER_CREDENTIAL_STORAGE_MODE_KEY) return;
    const previous = credentialStorageLocation();
    const next = syncBrowserCredentialStorageModeFromStorage();
    if (previous === next) return;
    if (next === "session") {
      usePluginCredentialRevision.setState((state) => ({ revision: state.revision + 1 }));
    } else if (next === "browser") {
      hydrateBrowserProjectCredentials();
      usePluginCredentialRevision.setState((state) => ({ revision: state.revision + 1 }));
    }
  };

  window.addEventListener("pagehide", handleSessionEnd);
  window.addEventListener("unload", handleSessionEnd);
  window.addEventListener("storage", handleStorage);

  return () => {
    lifecycleListenersInstalled = false;
    if (typeof window.removeEventListener === "function") {
      window.removeEventListener("pagehide", handleSessionEnd);
      window.removeEventListener("unload", handleSessionEnd);
      window.removeEventListener("storage", handleStorage);
    }
  };
}

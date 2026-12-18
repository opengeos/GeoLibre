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
  credentialStorageLocation,
  setBrowserCredentialStorageModePersistFailed,
  setBrowserCredentialStoragePurgeFailed,
  setStoredBrowserCredentialStorageMode,
  syncBrowserCredentialStorageModeFromStorage,
  type BrowserCredentialStorageMode,
} from "./credential-store";
import {
  isSecretAssistantField,
  stripDesktopSettingsSecretsForSession,
} from "./desktop-settings-secrets";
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
    return { mode: "browser", storageCleanupFailed: false, modePersistFailed: false };
  }

  if (nextMode === "session") {
    // Capture currently persisted values into memory before removing them from
    // browser storage so the active page session continues uninterrupted.
    snapshotBrowserProjectCredentialsToMemory();
    snapshotBrowserPluginCredentialsToMemory();
    snapshotBrowserPostgresConnectionsToMemory();
    snapshotBrowserShareSessionsToMemory();

    // Persist the mode preference first so any cross-tab storage events fired
    // by the purge below already observe `"session"`. If localStorage is full,
    // purge stored credentials to free quota and retry persisting the choice.
    let modePersisted = setStoredBrowserCredentialStorageMode("session");
    const allRemoved = purgeAllPersistedBrowserCredentials();
    if (!modePersisted) {
      modePersisted = setStoredBrowserCredentialStorageMode("session");
    }
    const storageCleanupFailed = !allRemoved;
    const modePersistFailed = !modePersisted;
    setBrowserCredentialStoragePurgeFailed(storageCleanupFailed);
    setBrowserCredentialStorageModePersistFailed(modePersistFailed);

    usePluginCredentialRevision.setState((state) => ({ revision: state.revision + 1 }));
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new Event(POSTGRES_CONNECTIONS_CHANGED_EVENT));
    }
    return { mode: "session", storageCleanupFailed, modePersistFailed };
  }

  const modePersisted = setStoredBrowserCredentialStorageMode("browser");
  flushDesktopSettingsToBrowserStorage();
  flushSessionProjectCredentialsToBrowserStorage();
  flushSessionPluginCredentialsToBrowserStorage();
  flushSessionPostgresConnectionsToBrowserStorage();
  flushSessionShareSessionsToStorage();
  return { mode: "browser", storageCleanupFailed: false, modePersistFailed: !modePersisted };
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
}

let lifecycleListenersInstalled = false;

/**
 * Installs page-session-end cleanup (`pagehide`) and cross-tab mode
 * synchronization (`storage`) for browser builds. Avoids `unload` listeners,
 * which Chromium blocks under Permissions-Policy and which disqualify bfcache.
 * Idempotent; returns a disposer primarily for unit tests.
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
    // Ignore `event.key === null` (`localStorage.clear()`): clearing browser
    // storage in another tab must never revert a session-only tab to persistent
    // mode or flush its in-memory secrets into localStorage.
    if (event.key !== BROWSER_CREDENTIAL_STORAGE_MODE_KEY) return;
    const previous = credentialStorageLocation();
    const next = syncBrowserCredentialStorageModeFromStorage();
    if (previous === next) return;
    if (next === "session") {
      // `sessionStorage` is per tab, so purge this tab's Share OAuth entries
      // too while keeping any active sign-in working in memory.
      snapshotBrowserShareSessionsToMemory();
      if (!purgeBrowserShareSessionsFromStorage()) {
        setBrowserCredentialStoragePurgeFailed(true);
      }
      usePluginCredentialRevision.setState((state) => ({ revision: state.revision + 1 }));
    } else if (next === "browser") {
      // Only flush in-memory credentials when another tab explicitly selected
      // `"browser"` (never when the preference key was simply deleted).
      if (event.newValue === "browser") {
        flushSessionProjectCredentialsToBrowserStorage();
        flushSessionPluginCredentialsToBrowserStorage();
        flushSessionPostgresConnectionsToBrowserStorage();
        flushSessionShareSessionsToStorage();
      }
      usePluginCredentialRevision.setState((state) => ({ revision: state.revision + 1 }));
    }
  };

  window.addEventListener("pagehide", handleSessionEnd);
  window.addEventListener("storage", handleStorage);

  return () => {
    lifecycleListenersInstalled = false;
    if (typeof window.removeEventListener === "function") {
      window.removeEventListener("pagehide", handleSessionEnd);
      window.removeEventListener("storage", handleStorage);
    }
  };
}

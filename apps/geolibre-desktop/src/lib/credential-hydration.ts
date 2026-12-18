/**
 * Desktop startup: loads credentials from the OS credential store into memory
 * and migrates legacy plaintext localStorage values into it (issue #1667).
 * `main.tsx` awaits this before rendering, so every consumer, including the
 * plugin `app.credentials` API (plugin-owned tokens), can keep reading
 * the settings store, the PostGIS list and the share sign-in synchronously.
 * Every account is read in one call: with a locked keyring each separate read
 * shows its own unlock prompt, so a cancelled prompt would reappear.
 *
 * A legacy localStorage value is removed only after its credential-store write
 * succeeded; when both hold a value, the legacy one wins because it is what
 * the user last saw. Any failure keeps the session running on in-memory values
 * and raises the credential-storage warning.
 */
import {
  credentialStorageLocation,
  readSecureCredentials,
  reportCredentialStorageError,
  syncBrowserCredentialStorageModeFromStorage,
  writeSecureCredential,
} from "./credential-store";
import {
  desktopSettingsSecretAccounts,
  mergeDesktopSettingsSecrets,
  splitDesktopSettingsSecrets,
} from "./desktop-settings-secrets";
import {
  POSTGRES_CONNECTION_IDS_STORAGE_KEY,
  POSTGRES_CONNECTIONS_STORAGE_KEY,
  hydrateBrowserPostgresConnections,
  postgresConnectionAccount,
  readBrowserPostgresConnections,
  readKeychainPostgresIds,
  resumePostgresCredentialDeletions,
  setKeychainPostgresConnections,
  setPostgresKeychainWritable,
  type KeychainPostgresConnection,
} from "./saved-postgres-connections";
import {
  mssqlConnectionAccount,
  readSavedMssqlConnections,
  setKeychainMssqlSecrets,
  setMssqlKeychainWritable,
  type MssqlStoredSecret,
} from "./saved-mssql-connections";
import {
  setPreservedLegacyCredentialSecrets,
  setSettingsKeychainWritable,
  shouldPersistDesktopSettings,
  useDesktopSettingsStore,
} from "../hooks/useDesktopSettings";
import { desktopShareSessionAccounts, hydrateDesktopShareSession } from "./share-oauth";
import {
  hydrateBrowserProjectCredentials,
  hydrateProjectCredentials,
  readProjectCredentialIndex,
  setProjectCredentialsWritable,
} from "./project-credentials";
import {
  hydrateBrowserPluginCredentials,
  hydratePluginCredentials,
  readPluginCredentialIndex,
} from "./plugin-credentials";
import {
  installSessionOnlyUnloadCleanup,
  purgePersistedBrowserCredentialsOnStartup,
} from "./browser-credential-mode";

export async function hydrateDesktopCredentials(): Promise<void> {
  syncBrowserCredentialStorageModeFromStorage();
  if (credentialStorageLocation() !== "keychain") {
    hydrateBrowserProjectCredentials();
    if (credentialStorageLocation() === "session") {
      purgePersistedBrowserCredentialsOnStartup();
    } else {
      hydrateBrowserPluginCredentials();
      hydrateBrowserPostgresConnections();
    }
    installSessionOnlyUnloadCleanup();
    return;
  }
  let postgresIds: string[] | null;
  const mssqlIds = readSavedMssqlConnections().map((profile) => profile.id);
  try {
    postgresIds = readKeychainPostgresIds();
  } catch (error) {
    reportCredentialStorageError(error);
    postgresIds = null;
  }
  // Not gated by shouldPersistDesktopSettings(): project credentials are
  // unrelated to the shared-settings session.
  let projectAccounts: string[] | null;
  try {
    projectAccounts = readProjectCredentialIndex();
  } catch (error) {
    reportCredentialStorageError(error);
    projectAccounts = null;
  }
  let pluginAccounts: string[] | null;
  try {
    pluginAccounts = readPluginCredentialIndex();
  } catch (error) {
    reportCredentialStorageError(error);
    pluginAccounts = null;
  }
  const settingsAccounts = shouldPersistDesktopSettings()
    ? desktopSettingsSecretAccounts(
        splitDesktopSettingsSecrets(useDesktopSettingsStore.getState().desktopSettings)
          .publicSettings,
      )
    : [];
  const accounts = [
    ...(postgresIds ?? []).map(postgresConnectionAccount),
    ...mssqlIds.map(mssqlConnectionAccount),
    ...settingsAccounts,
    ...desktopShareSessionAccounts(),
    ...(projectAccounts ?? []),
    ...(pluginAccounts ?? []),
  ];
  // `null` means the read failed and was reported; nothing else touches the
  // keychain during hydration, so a dismissed unlock prompt stays dismissed.
  // The read is made even with no accounts (which never prompts): it is this
  // page load's only one, so making it closes reads before plugins load.
  let stored: Readonly<Record<string, string>> | null;
  try {
    stored = await readSecureCredentials(accounts);
  } catch (error) {
    reportCredentialStorageError(error);
    stored = null;
  }
  try {
    await hydratePostgresConnections(postgresIds, stored);
    await resumePostgresCredentialDeletions();
    hydrateMssqlSecrets(mssqlIds, stored);
    await hydrateSettingsSecrets(stored);
    await hydrateProjectCredentials(projectAccounts, stored);
    await hydratePluginCredentials(pluginAccounts, stored);
  } catch (error) {
    // Unforeseen failure: fall back to a session-only state that never writes
    // plaintext and never drops the legacy values.
    reportCredentialStorageError(error);
    setMssqlKeychainWritable(false);
    setKeychainMssqlSecrets({});
    setPostgresKeychainWritable(false);
    setSettingsKeychainWritable(false);
    setProjectCredentialsWritable(false);
    await hydratePluginCredentials(null, null);
    setKeychainPostgresConnections(withNewIds(readBrowserPostgresConnections()));
    const { secrets } = splitDesktopSettingsSecrets(
      useDesktopSettingsStore.getState().desktopSettings,
    );
    if (Object.keys(secrets).length > 0) setPreservedLegacyCredentialSecrets(secrets);
  }
  // Never rejects; a failure starts signed out with the credential warning.
  await hydrateDesktopShareSession(stored);
}
function hydrateMssqlSecrets(ids: string[], stored: Readonly<Record<string, string>> | null): void {
  if (stored === null) {
    setMssqlKeychainWritable(false);
    setKeychainMssqlSecrets({});
    return;
  }
  const secrets: Record<string, MssqlStoredSecret> = {};
  for (const id of ids) {
    const value = stored[mssqlConnectionAccount(id)];
    if (!value) continue;
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === "object") {
        const item = parsed as Record<string, unknown>;
        secrets[id] = {
          ...(typeof item.password === "string" ? { password: item.password } : {}),
          ...(typeof item.clientSecret === "string" ? { clientSecret: item.clientSecret } : {}),
        };
      }
    } catch {
      // Skip malformed credentials; reconnect can collect them again.
    }
  }
  setKeychainMssqlSecrets(secrets);
  setMssqlKeychainWritable(true);
}

function withNewIds(connections: string[]): KeychainPostgresConnection[] {
  return connections.map((connection) => ({
    id: crypto.randomUUID(),
    connection,
  }));
}

async function hydratePostgresConnections(
  ids: string[] | null,
  stored: Readonly<Record<string, string>> | null,
): Promise<void> {
  const legacy = readBrowserPostgresConnections();
  if (ids === null || stored === null) {
    // The caller already reported the failure.
    setPostgresKeychainWritable(false);
    setKeychainPostgresConnections(withNewIds(legacy));
    return;
  }

  if (legacy.length === 0) {
    const entries = ids.flatMap((id) => {
      const connection = stored[postgresConnectionAccount(id)];
      return connection ? [{ id, connection }] : [];
    });
    setKeychainPostgresConnections(entries);
    if (entries.length < ids.length) {
      // An indexed id has no credential: its keychain write failed or was
      // interrupted after the index was written. The read reports an account
      // as missing only when it has no entry (any other error throws above),
      // so dropping the id erases nothing. Rewrite the index and stay
      // writable; otherwise one failed save would lock the list for good.
      reportCredentialStorageError(
        new Error("A saved PostGIS connection could not be restored from your system keychain."),
      );
      try {
        window.localStorage.setItem(
          POSTGRES_CONNECTION_IDS_STORAGE_KEY,
          JSON.stringify(entries.map(({ id }) => id)),
        );
      } catch (error) {
        reportCredentialStorageError(error);
        setPostgresKeychainWritable(false);
        return;
      }
    }
    setPostgresKeychainWritable(true);
    return;
  }

  // Migrate. Reuse ids already holding the same DSN, then ids whose credential
  // is missing (an interrupted earlier migration), so retries leak no entries.
  const unused = new Set(ids);
  const takeId = (predicate: (id: string) => boolean) => {
    const id = [...unused].find(predicate);
    if (id !== undefined) unused.delete(id);
    return id;
  };
  const matched = legacy.map((connection) =>
    takeId((id) => stored[postgresConnectionAccount(id)] === connection),
  );
  const entries: KeychainPostgresConnection[] = legacy.map((connection, index) => ({
    connection,
    id:
      matched[index] ??
      takeId((id) => stored[postgresConnectionAccount(id)] === undefined) ??
      crypto.randomUUID(),
  }));
  setKeychainPostgresConnections(entries);

  try {
    window.localStorage.setItem(
      POSTGRES_CONNECTION_IDS_STORAGE_KEY,
      JSON.stringify(entries.map(({ id }) => id)),
    );
    for (const { id, connection } of entries) {
      if (stored[postgresConnectionAccount(id)] !== connection) {
        await writeSecureCredential(postgresConnectionAccount(id), connection);
      }
    }
    // The legacy list wins: credentials it no longer references are removed.
    for (const id of unused) {
      if (stored[postgresConnectionAccount(id)] !== undefined) {
        await writeSecureCredential(postgresConnectionAccount(id), "");
      }
    }
    window.localStorage.removeItem(POSTGRES_CONNECTIONS_STORAGE_KEY);
  } catch (error) {
    reportCredentialStorageError(error);
    setPostgresKeychainWritable(false);
    return;
  }
  setPostgresKeychainWritable(true);
}

async function hydrateSettingsSecrets(
  stored: Readonly<Record<string, string>> | null,
): Promise<void> {
  // A shared-settings URL session never persists, so it never touches credentials.
  if (!shouldPersistDesktopSettings()) return;

  const { publicSettings, secrets: legacy } = splitDesktopSettingsSecrets(
    useDesktopSettingsStore.getState().desktopSettings,
  );
  const hasLegacy = Object.keys(legacy).length > 0;

  if (stored === null) {
    // The caller reported the failed read. The store still holds the loaded
    // legacy values, so this session works.
    setSettingsKeychainWritable(false);
    if (hasLegacy) setPreservedLegacyCredentialSecrets(legacy);
    return;
  }

  const merged = mergeDesktopSettingsSecrets(publicSettings, {
    ...stored,
    ...legacy,
  });
  try {
    for (const [account, value] of Object.entries(legacy)) {
      await writeSecureCredential(account, value);
    }
  } catch (error) {
    reportCredentialStorageError(error);
    setSettingsKeychainWritable(false);
    setPreservedLegacyCredentialSecrets(legacy);
    useDesktopSettingsStore.getState().setDesktopSettings(merged);
    return;
  }

  setSettingsKeychainWritable(true);
  setPreservedLegacyCredentialSecrets(null);
  // The persistence hook's mount-time save writes the stripped blob.
  useDesktopSettingsStore.getState().setDesktopSettings(merged);
}

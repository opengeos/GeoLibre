/**
 * Local store for the credentials a project refers to by name (issue #1667):
 * geocoding API keys and secret environment variables. Packaged Tauri builds
 * (desktop, iOS, Android) keep the values in the OS credential store under the
 * device-wide accounts from `@geolibre/core`'s `project-credential-refs`; the
 * web build and Jupyter embed keep them in browser localStorage. This module
 * mirrors them in memory so the core overlay can read them synchronously.
 *
 * The native credential store cannot be enumerated, so desktop indexes the
 * accounts that have an entry in localStorage (non-secret). As with the PostGIS
 * list, the index is written before the credentials so a crash cannot leave an
 * unindexed credential behind, and a malformed index fails hydration rather
 * than being partially read.
 */
import { setProjectCredentialLookup } from "@geolibre/core";
import { create } from "zustand";
import {
  credentialStorageLocation,
  isStorableCredentialAccount,
  hasPendingCredential,
  queueCredentialChanges,
  reportCredentialStorageError,
  writeSecureCredential,
} from "./credential-store";

/** Desktop: non-secret JSON array of accounts that have a stored value. */
export const PROJECT_CREDENTIAL_ACCOUNTS_STORAGE_KEY = "geolibre.projectCredentials.accounts";
/** Web/embed: the localStorage key is `${prefix}${account}`. */
export const PROJECT_CREDENTIAL_BROWSER_KEY_PREFIX = "geolibre.projectCredential.";

/** Account → stored value, for this session. */
export const useProjectCredentialStore = create<{ values: Readonly<Record<string, string>> }>(
  () => ({ values: {} }),
);

/** Desktop: false until hydration succeeds; edits then stay in memory. */
let writable = false;
/** Web: null until localStorage is probed; false when storage is unavailable. */
let browserWritable: boolean | null = null;

export function setProjectCredentialsWritable(value: boolean): void {
  writable = value;
}

/** The localStorage key for one project credential in the browser build. */
export function browserProjectCredentialKey(account: string): string {
  return `${PROJECT_CREDENTIAL_BROWSER_KEY_PREFIX}${account}`;
}

/** Whether project credentials are kept in the OS keychain right now. */
export function projectCredentialsInKeychain(): boolean {
  return credentialStorageLocation() === "keychain" && writable;
}

/**
 * Whether project credentials are kept locally (OS keychain on Tauri, browser
 * localStorage on the web) instead of inside the project file.
 */
export function projectCredentialsStoredLocally(): boolean {
  if (credentialStorageLocation() === "keychain") return writable;
  ensureBrowserProjectCredentialsHydrated();
  return browserWritable === true;
}

function readBrowserProjectCredentials(): Record<string, { key: string; value: string }> {
  const found: Record<string, { key: string; value: string }> = {};
  if (typeof window === "undefined") return found;
  const storage = window.localStorage;
  if (typeof storage.length !== "number" || typeof storage.key !== "function") return found;
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (!key || !key.startsWith(PROJECT_CREDENTIAL_BROWSER_KEY_PREFIX)) continue;
    const account = key.slice(PROJECT_CREDENTIAL_BROWSER_KEY_PREFIX.length);
    if (!account.startsWith("project.") || !isStorableCredentialAccount(account)) continue;
    const value = storage.getItem(key);
    if (value) found[account] = { key, value };
  }
  return found;
}

function ensureBrowserProjectCredentialsHydrated(): void {
  if (credentialStorageLocation() !== "browser" || browserWritable !== null) return;
  hydrateBrowserProjectCredentials();
}

/**
 * Loads browser-stored project credentials from localStorage into memory and
 * installs the core lookup. Safe to call again (for example in tests after
 * updating localStorage).
 */
export function hydrateBrowserProjectCredentials(): void {
  if (credentialStorageLocation() !== "browser") return;
  setProjectCredentialLookup((account) => useProjectCredentialStore.getState().values[account]);
  if (typeof window === "undefined") {
    browserWritable = false;
    return;
  }
  try {
    const entries = readBrowserProjectCredentials();
    useProjectCredentialStore.setState({
      values: Object.fromEntries(
        Object.entries(entries).map(([account, { value }]) => [account, value]),
      ),
    });
    browserWritable = true;
  } catch {
    browserWritable = false;
  }
}

/**
 * Reads the desktop account index. Throws on unreadable storage or a malformed
 * index rather than returning a partial list, which would orphan entries.
 */
export function readProjectCredentialIndex(): string[] {
  const value = window.localStorage.getItem(PROJECT_CREDENTIAL_ACCOUNTS_STORAGE_KEY);
  if (value === null) return [];
  const parsed: unknown = JSON.parse(value);
  if (
    !Array.isArray(parsed) ||
    new Set(parsed).size !== parsed.length ||
    !parsed.every(
      (account) =>
        typeof account === "string" &&
        account.startsWith("project.") &&
        isStorableCredentialAccount(account),
    )
  ) {
    throw new Error("The saved project credential index is malformed.");
  }
  return parsed as string[];
}

/**
 * Loads the indexed project credentials from the startup keychain read and
 * installs the core lookup, migrating any browser-prefixed localStorage
 * entries into the native credential store. `index` or `stored` is `null` when
 * reading it failed (the caller reported it): the session then keeps working
 * on whatever the project files (or unmigrated localStorage entries) carry and
 * edits stay in memory.
 */
export async function hydrateProjectCredentials(
  index: readonly string[] | null,
  stored: Readonly<Record<string, string>> | null,
): Promise<void> {
  if (credentialStorageLocation() !== "keychain") return;
  setProjectCredentialLookup((account) => useProjectCredentialStore.getState().values[account]);
  let legacy: Record<string, { key: string; value: string }> = {};
  try {
    legacy = readBrowserProjectCredentials();
  } catch {
    // Unreadable storage: skip browser-prefix migration scan.
  }
  if (index === null || stored === null) {
    if (Object.keys(legacy).length > 0) {
      useProjectCredentialStore.setState({
        values: Object.fromEntries(
          Object.entries(legacy).map(([account, { value }]) => [account, value]),
        ),
      });
    }
    setProjectCredentialsWritable(false);
    return;
  }
  const present = index.filter((account) => stored[account] !== undefined);
  const values: Record<string, string> = Object.fromEntries(
    present.map((account) => [account, stored[account]]),
  );
  // Legacy browser-stored values win when both exist (matching Settings and plugin credentials).
  for (const [account, { value }] of Object.entries(legacy)) values[account] = value;
  useProjectCredentialStore.setState({ values });

  const nextIndex = [...new Set([...present, ...Object.keys(legacy)])];
  const indexChanged =
    nextIndex.length !== index.length || nextIndex.some((account, i) => account !== index[i]);
  if (present.length !== index.length) {
    // An indexed write that never landed (crash, failed write). Its value was
    // session-only at the time, so drop it from the index.
    console.warn(
      "[GeoLibre] Dropping project credentials missing from the credential store",
      index.filter((account) => stored[account] === undefined),
    );
  }
  try {
    if (indexChanged) {
      window.localStorage.setItem(
        PROJECT_CREDENTIAL_ACCOUNTS_STORAGE_KEY,
        JSON.stringify(nextIndex),
      );
    }
    for (const [account, { key, value }] of Object.entries(legacy)) {
      if (stored[account] !== value) await writeSecureCredential(account, value);
      window.localStorage.removeItem(key);
    }
  } catch (error) {
    reportCredentialStorageError(error);
    setProjectCredentialsWritable(false);
    return;
  }
  setProjectCredentialsWritable(true);
}

/**
 * Applies credential changes (`""` deletes) to the session cache and, when
 * writable, to the local credential store (OS keychain on Tauri, localStorage
 * on the web). Resolves `true` only when every change is durably stored; the
 * cache is updated either way so the session keeps working. A name the store
 * would reject is kept in the session only and makes the result `false`, so a
 * project save keeps the value in the file (behind the keep/strip prompt)
 * rather than losing it.
 */
export async function rememberProjectCredentials(
  changes: Readonly<Record<string, string>>,
): Promise<boolean> {
  const accounts = Object.keys(changes);
  if (accounts.length === 0) return true;

  if (credentialStorageLocation() === "browser") {
    ensureBrowserProjectCredentialsHydrated();
  }

  const current = useProjectCredentialStore.getState().values;
  const values = { ...current };
  for (const account of accounts) {
    if (changes[account]) values[account] = changes[account];
    else delete values[account];
  }
  useProjectCredentialStore.setState({ values });

  if (credentialStorageLocation() === "browser") {
    if (browserWritable !== true) return false;
    const storable = accounts.filter(isStorableCredentialAccount);
    let allStored = true;
    for (const account of storable) {
      try {
        const key = browserProjectCredentialKey(account);
        if (changes[account]) window.localStorage.setItem(key, changes[account]);
        else window.localStorage.removeItem(key);
      } catch {
        allStored = false;
      }
    }
    return allStored && storable.length === accounts.length;
  }

  if (!projectCredentialsInKeychain()) return false;

  const storable = accounts.filter(isStorableCredentialAccount);
  const previous: Record<string, string> = {};
  const storableChanges: Record<string, string> = {};
  for (const account of storable) {
    if (current[account]) previous[account] = current[account];
    storableChanges[account] = changes[account];
  }
  if (storable.length > 0) {
    try {
      const index = new Set(readProjectCredentialIndex());
      for (const account of storable) {
        if (changes[account]) index.add(account);
        else index.delete(account);
      }
      window.localStorage.setItem(
        PROJECT_CREDENTIAL_ACCOUNTS_STORAGE_KEY,
        JSON.stringify([...index]),
      );
    } catch (error) {
      reportCredentialStorageError(error);
      return false;
    }
    await queueCredentialChanges(previous, storableChanges);
  }
  return (
    storable.length === accounts.length &&
    storable.every((account) => !hasPendingCredential(account))
  );
}

/**
 * The changes that undo `changes` against the session cache as it is now
 * (`""` deletes an account that had no value). Take it before calling
 * {@link rememberProjectCredentials}, and apply it if the operation the
 * credentials were stored for is abandoned, so a save that never lands does
 * not leave its values in the device-wide store.
 */
export function projectCredentialRollback(
  changes: Readonly<Record<string, string>>,
): Record<string, string> {
  const current = useProjectCredentialStore.getState().values;
  const rollback: Record<string, string> = {};
  for (const [account, value] of Object.entries(changes)) {
    const previous = current[account] ?? "";
    if (previous !== value) rollback[account] = previous;
  }
  return rollback;
}

/**
 * Local store for the credentials a project refers to by name (issue #1667):
 * geocoding API keys and secret environment variables. Packaged Tauri builds
 * (desktop, iOS, Android) keep the values in the OS credential store under the
 * device-wide accounts from `@geolibre/core`'s `project-credential-refs`.
 *
 * The web build and Jupyter embed keep them in browser `localStorage` so keys
 * survive browser restarts and stay out of saved `.geolibre.json` project
 * files. This accepts the same deliberate "credential in localStorage"
 * trade-off as `shareToken`, `mapboxAccessToken`, `cesiumIonToken`,
 * `arcgisApiKey`, and AI provider keys in `useDesktopSettings.ts`: any script
 * running on the origin could read them, mitigated by the web CSP in
 * `docker/nginx.conf` and disclosed in Settings notices and docs.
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

interface ProjectCredentialState {
  /** Account → stored value, for this session. */
  values: Readonly<Record<string, string>>;
  /**
   * Accounts whose latest durable write failed (localStorage on web, index or
   * OS keychain on native) and remain session-only until a later write or
   * delete for that same account succeeds.
   */
  failedAccounts: Readonly<Record<string, true>>;
  /** Web: whether browser localStorage is available for project credentials. */
  browserWritable: boolean;
}

export const useProjectCredentialStore = create<ProjectCredentialState>(() => ({
  values: {},
  failedAccounts: {},
  browserWritable: false,
}));

/** Desktop: false until hydration succeeds; edits then stay in memory. */
let writable = false;
/** Web: true once the cross-tab `storage` listener is attached. */
let storageListenerAttached = false;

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
 * localStorage on the web, or memory only in browser session-only mode) instead
 * of inside the project file. Pure read (never mutates store state during render).
 */
export function projectCredentialsStoredLocally(): boolean {
  const location = credentialStorageLocation();
  if (location === "keychain") return writable;
  if (location === "session") return true;
  return useProjectCredentialStore.getState().browserWritable;
}

function readBrowserProjectCredentials(): Record<string, string> {
  const found: Record<string, string> = {};
  if (typeof window === "undefined") return found;
  const storage = window.localStorage;
  if (typeof storage.length !== "number" || typeof storage.key !== "function") return found;
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (!key || !key.startsWith(PROJECT_CREDENTIAL_BROWSER_KEY_PREFIX)) continue;
    const account = key.slice(PROJECT_CREDENTIAL_BROWSER_KEY_PREFIX.length);
    if (!account.startsWith("project.") || !isStorableCredentialAccount(account)) continue;
    const value = storage.getItem(key);
    if (value) found[account] = value;
  }
  return found;
}

function attachBrowserStorageListener(): void {
  if (
    storageListenerAttached ||
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  ) {
    return;
  }
  storageListenerAttached = true;
  window.addEventListener("storage", (event: StorageEvent) => {
    if (credentialStorageLocation() !== "browser") return;
    if (event.key === null) {
      // Storage was cleared in another tab: re-read from localStorage while
      // keeping any unresolved failed-write status intact.
      try {
        useProjectCredentialStore.setState({ values: readBrowserProjectCredentials() });
      } catch {
        // Keep current session values if localStorage is temporarily unreadable.
      }
      return;
    }
    if (!event.key.startsWith(PROJECT_CREDENTIAL_BROWSER_KEY_PREFIX)) return;
    const account = event.key.slice(PROJECT_CREDENTIAL_BROWSER_KEY_PREFIX.length);
    if (!account.startsWith("project.") || !isStorableCredentialAccount(account)) return;
    let storedValue: string | null;
    try {
      storedValue = window.localStorage.getItem(event.key);
    } catch {
      return;
    }
    useProjectCredentialStore.setState((state) => {
      const values = { ...state.values };
      if (storedValue) values[account] = storedValue;
      else delete values[account];
      return { values };
    });
  });
}

/**
 * Loads browser-stored project credentials from localStorage into memory and
 * installs the core lookup. In browser session-only mode, installs the lookup
 * with an empty in-memory map without reading localStorage. Safe to call again
 * (for example in tests after updating localStorage).
 */
export function hydrateBrowserProjectCredentials(): void {
  const location = credentialStorageLocation();
  if (location === "keychain") return;
  setProjectCredentialLookup((account) => useProjectCredentialStore.getState().values[account]);
  if (location === "session") {
    useProjectCredentialStore.setState({
      values: {},
      failedAccounts: {},
      browserWritable: true,
    });
    attachBrowserStorageListener();
    return;
  }
  if (typeof window === "undefined") {
    useProjectCredentialStore.setState({ browserWritable: false });
    return;
  }
  try {
    useProjectCredentialStore.setState({
      values: readBrowserProjectCredentials(),
      failedAccounts: {},
      browserWritable: true,
    });
    attachBrowserStorageListener();
  } catch {
    useProjectCredentialStore.setState({ browserWritable: false });
  }
}

/**
 * Merges any browser-stored project credentials into memory before switching
 * to session-only mode so active keys keep working for this page session.
 */
export function snapshotBrowserProjectCredentialsToMemory(): void {
  if (credentialStorageLocation() === "keychain") return;
  setProjectCredentialLookup((account) => useProjectCredentialStore.getState().values[account]);
  let stored: Record<string, string> = {};
  try {
    stored = readBrowserProjectCredentials();
  } catch {
    // Keep current in-memory values if localStorage is unreadable.
  }
  useProjectCredentialStore.setState((state) => ({
    values: { ...stored, ...state.values },
    failedAccounts: {},
    browserWritable: true,
  }));
}

/**
 * Removes every browser-prefixed project credential entry from localStorage.
 * Returns false if reading keys or removing an entry failed.
 */
export function purgeBrowserProjectCredentialsFromStorage(): boolean {
  if (typeof window === "undefined") return true;
  let keys: string[];
  try {
    const storage = window.localStorage;
    if (typeof storage.length !== "number" || typeof storage.key !== "function") return true;
    keys = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key && key.startsWith(PROJECT_CREDENTIAL_BROWSER_KEY_PREFIX)) {
        keys.push(key);
      }
    }
  } catch {
    return false;
  }
  let allRemoved = true;
  for (const key of keys) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      allRemoved = false;
    }
  }
  return allRemoved;
}

/** Accounts explicitly written or deleted in this tab while in session-only mode. */
const sessionEditedAccounts = new Set<string>();

/**
 * Persists current in-memory project credentials back to localStorage when
 * switching from session-only mode to persistent browser storage. When
 * `onlyExplicitSessionWrites` is true (sibling-tab adoption), only accounts
 * explicitly edited in this tab during session mode are written or deleted so
 * deletions made in another tab are not resurrected. Returns whether every
 * attempted persistence operation succeeded.
 */
export function flushSessionProjectCredentialsToBrowserStorage(options?: {
  onlyExplicitSessionWrites?: boolean;
}): boolean {
  if (credentialStorageLocation() !== "browser") return true;
  setProjectCredentialLookup((account) => useProjectCredentialStore.getState().values[account]);
  if (typeof window === "undefined") {
    useProjectCredentialStore.setState({ browserWritable: false });
    return false;
  }
  attachBrowserStorageListener();
  const currentValues = useProjectCredentialStore.getState().values;
  let storedValues: Record<string, string>;
  try {
    storedValues = readBrowserProjectCredentials();
  } catch {
    useProjectCredentialStore.setState({ browserWritable: false });
    return false;
  }
  const onlyExplicit = options?.onlyExplicitSessionWrites === true;
  const accountsToProcess = onlyExplicit
    ? [...sessionEditedAccounts]
    : [...new Set([...Object.keys(currentValues), ...sessionEditedAccounts])];
  const failedAccounts: Record<string, true> = {};
  const nextValues: Record<string, string> = { ...storedValues };
  for (const account of accountsToProcess) {
    const value = currentValues[account] ?? "";
    if (!isStorableCredentialAccount(account)) {
      if (value) {
        failedAccounts[account] = true;
        nextValues[account] = value;
      }
      continue;
    }
    try {
      const key = browserProjectCredentialKey(account);
      if (value) {
        window.localStorage.setItem(key, value);
        nextValues[account] = value;
      } else {
        window.localStorage.removeItem(key);
        delete nextValues[account];
      }
      sessionEditedAccounts.delete(account);
    } catch {
      failedAccounts[account] = true;
      if (value) nextValues[account] = value;
      else delete nextValues[account];
    }
  }
  useProjectCredentialStore.setState({
    values: nextValues,
    failedAccounts,
    browserWritable: true,
  });
  return Object.keys(failedAccounts).length === 0;
}

/** Clears all in-memory project credentials when a session-only page ends. */
export function clearSessionProjectCredentials(): void {
  sessionEditedAccounts.clear();
  useProjectCredentialStore.setState({
    values: {},
    failedAccounts: {},
  });
}

// Hydrate synchronously on load in browser environments so components and tests
// never trigger store writes while rendering.
if (typeof window !== "undefined" && credentialStorageLocation() !== "keychain") {
  hydrateBrowserProjectCredentials();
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
 * Loads the indexed project credentials from the startup keychain read,
 * migrates any browser-prefixed `localStorage` project credentials into the
 * keychain, and installs the core lookup. `index` or `stored` is `null` when
 * reading failed (the caller reported it): the session then keeps working on
 * any browser-prefixed or project-file values in memory.
 */
export async function hydrateProjectCredentials(
  index: readonly string[] | null,
  stored: Readonly<Record<string, string>> | null,
): Promise<void> {
  if (credentialStorageLocation() !== "keychain") return;
  setProjectCredentialLookup((account) => useProjectCredentialStore.getState().values[account]);
  let legacy: Record<string, string> = {};
  try {
    legacy = readBrowserProjectCredentials();
  } catch {
    // Unreadable localStorage: skip browser-prefix scan.
  }
  if (index === null || stored === null) {
    useProjectCredentialStore.setState({ values: legacy, failedAccounts: {} });
    setProjectCredentialsWritable(false);
    return;
  }
  const present = index.filter((account) => stored[account] !== undefined);
  const values: Record<string, string> = Object.fromEntries(
    present.map((account) => [account, stored[account]]),
  );
  // Plaintext browser-prefixed entries take precedence in memory because they
  // are what the user last saved before upgrading to native keychain storage.
  for (const [account, value] of Object.entries(legacy)) {
    values[account] = value;
  }
  useProjectCredentialStore.setState({ values, failedAccounts: {} });

  const nextIndex = new Set(present);
  let indexNeedsWrite = present.length !== index.length;
  if (indexNeedsWrite) {
    // An indexed write that never landed (crash, failed write). Its value was
    // session-only at the time, so drop it from the index.
    console.warn(
      "[GeoLibre] Dropping project credentials missing from the credential store",
      index.filter((account) => stored[account] === undefined),
    );
  }

  let migrationFailed = false;
  for (const [account, value] of Object.entries(legacy)) {
    try {
      if (stored[account] !== value) {
        await writeSecureCredential(account, value);
      }
      // Only add to the index and remove the plaintext localStorage copy after
      // the keychain write has succeeded.
      nextIndex.add(account);
      window.localStorage.setItem(
        PROJECT_CREDENTIAL_ACCOUNTS_STORAGE_KEY,
        JSON.stringify([...nextIndex]),
      );
      indexNeedsWrite = false;
      window.localStorage.removeItem(browserProjectCredentialKey(account));
    } catch (error) {
      reportCredentialStorageError(error);
      migrationFailed = true;
    }
  }

  if (indexNeedsWrite) {
    try {
      window.localStorage.setItem(
        PROJECT_CREDENTIAL_ACCOUNTS_STORAGE_KEY,
        JSON.stringify([...nextIndex]),
      );
    } catch (error) {
      reportCredentialStorageError(error);
      setProjectCredentialsWritable(false);
      return;
    }
  }

  setProjectCredentialsWritable(!migrationFailed);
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

  const current = useProjectCredentialStore.getState().values;
  const values = { ...current };
  for (const account of accounts) {
    if (changes[account]) values[account] = changes[account];
    else delete values[account];
  }
  useProjectCredentialStore.setState({ values });

  if (credentialStorageLocation() === "session") {
    for (const account of accounts) sessionEditedAccounts.add(account);
    useProjectCredentialStore.setState((state) => {
      const failedAccounts = { ...state.failedAccounts };
      for (const account of accounts) delete failedAccounts[account];
      return { failedAccounts };
    });
    return true;
  }

  if (credentialStorageLocation() === "browser") {
    if (!useProjectCredentialStore.getState().browserWritable) {
      useProjectCredentialStore.setState((state) => {
        const failedAccounts = { ...state.failedAccounts };
        for (const account of accounts) {
          if (changes[account]) failedAccounts[account] = true;
          else delete failedAccounts[account];
        }
        return { failedAccounts };
      });
      return false;
    }
    const storable = accounts.filter(isStorableCredentialAccount);
    let allStored = true;
    const failedAccounts = { ...useProjectCredentialStore.getState().failedAccounts };
    for (const account of accounts) {
      if (!isStorableCredentialAccount(account)) {
        if (changes[account]) failedAccounts[account] = true;
        else delete failedAccounts[account];
      }
    }
    for (const account of storable) {
      try {
        const key = browserProjectCredentialKey(account);
        if (changes[account]) window.localStorage.setItem(key, changes[account]);
        else window.localStorage.removeItem(key);
        delete failedAccounts[account];
      } catch {
        allStored = false;
        failedAccounts[account] = true;
      }
    }
    useProjectCredentialStore.setState({ failedAccounts });
    return allStored && storable.length === accounts.length;
  }

  if (!projectCredentialsInKeychain()) {
    useProjectCredentialStore.setState((state) => {
      const failedAccounts = { ...state.failedAccounts };
      for (const account of accounts) {
        if (changes[account]) failedAccounts[account] = true;
        else delete failedAccounts[account];
      }
      return { failedAccounts };
    });
    return false;
  }

  const storable = accounts.filter(isStorableCredentialAccount);
  const unstorable = accounts.filter((account) => !isStorableCredentialAccount(account));
  const previous: Record<string, string> = {};
  const storableChanges: Record<string, string> = {};
  for (const account of storable) {
    if (current[account]) previous[account] = current[account];
    storableChanges[account] = changes[account];
  }
  if (unstorable.length > 0) {
    useProjectCredentialStore.setState((state) => {
      const failedAccounts = { ...state.failedAccounts };
      for (const account of unstorable) {
        if (changes[account]) failedAccounts[account] = true;
        else delete failedAccounts[account];
      }
      return { failedAccounts };
    });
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
      useProjectCredentialStore.setState((state) => {
        const failedAccounts = { ...state.failedAccounts };
        for (const account of storable) failedAccounts[account] = true;
        return { failedAccounts };
      });
      return false;
    }
    const queuedAccounts = new Set(storable);
    for (const account of Object.keys(useProjectCredentialStore.getState().failedAccounts)) {
      if (hasPendingCredential(account)) queuedAccounts.add(account);
    }
    await queueCredentialChanges(previous, storableChanges);
    useProjectCredentialStore.setState((state) => {
      const failedAccounts = { ...state.failedAccounts };
      for (const account of queuedAccounts) {
        if (hasPendingCredential(account)) failedAccounts[account] = true;
        else delete failedAccounts[account];
      }
      return { failedAccounts };
    });
  }
  return (
    storable.length === accounts.length &&
    storable.every((account) => !hasPendingCredential(account))
  );
}

/**
 * Restores `rollback` captured before a save that never landed. On the browser
 * build, each account is restored in `localStorage` only when storage still
 * holds the value this save wrote (`expectedWritten`). Otherwise (another tab
 * updated/deleted it, or this save's own write failed so storage never changed),
 * `localStorage` is left intact and the in-memory session cache is reconciled
 * to match what is actually stored (including deleting absent keys).
 */
export async function rollbackProjectCredentials(
  rollback: Readonly<Record<string, string>>,
  expectedWritten: Readonly<Record<string, string>>,
): Promise<boolean> {
  if (credentialStorageLocation() !== "browser") {
    return rememberProjectCredentials(rollback);
  }
  const toRestore: Record<string, string> = {};
  const reconciled: Record<string, string> = {};
  for (const [account, restoreValue] of Object.entries(rollback)) {
    try {
      const stored = window.localStorage.getItem(browserProjectCredentialKey(account)) ?? "";
      const expected = expectedWritten[account] ?? "";
      if (stored !== expected) {
        // Either another tab changed/deleted the key, or our own write failed
        // and left the previous value (or absence) in localStorage. Reconcile
        // memory to `stored` without overwriting localStorage.
        reconciled[account] = stored;
        continue;
      }
    } catch {
      return false;
    }
    toRestore[account] = restoreValue;
  }
  if (Object.keys(reconciled).length > 0) {
    useProjectCredentialStore.setState((state) => {
      const values = { ...state.values };
      const failedAccounts = { ...state.failedAccounts };
      for (const [account, stored] of Object.entries(reconciled)) {
        if (stored) values[account] = stored;
        else delete values[account];
        delete failedAccounts[account];
      }
      return { values, failedAccounts };
    });
  }
  return rememberProjectCredentials(toRestore);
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

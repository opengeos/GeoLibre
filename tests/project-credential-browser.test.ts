import assert from "node:assert/strict";
import { describe, it } from "node:test";

// Web build (no Tauri runtime): project credentials live in localStorage.
const storage = new Map<string, string>([
  ["geolibre.projectCredential.project.geocoding.apiKey.mapbox", "saved-mapbox-geo"],
  ["geolibre.projectCredential.project.env.VITE_TIANDITU_API_KEY", "saved-tianditu"],
]);
let failSets = false;
const storageListeners: Array<(event: StorageEvent) => void> = [];

(globalThis as { window?: unknown }).window = {
  localStorage: {
    get length() {
      return storage.size;
    },
    key: (index: number) => [...storage.keys()][index] ?? null,
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (failSets) throw new Error("quota");
      storage.set(key, value);
    },
    removeItem: (key: string) => void storage.delete(key),
  },
  dispatchEvent: () => true,
  addEventListener: (type: string, listener: (event: StorageEvent) => void) => {
    if (type === "storage") storageListeners.push(listener);
  },
};

const { hydrateDesktopCredentials } =
  await import("../apps/geolibre-desktop/src/lib/credential-hydration");
const {
  browserProjectCredentialKey,
  hydrateBrowserProjectCredentials,
  projectCredentialRollback,
  projectCredentialsInKeychain,
  projectCredentialsStoredLocally,
  rememberProjectCredentials,
  rollbackProjectCredentials,
  useProjectCredentialStore,
} = await import("../apps/geolibre-desktop/src/lib/project-credentials");
const { lookupProjectCredential, resolveGeocoderConfig } = await import("@geolibre/core");

describe("browser project credentials", () => {
  it("hydrates saved geocoding and env credentials from localStorage at startup", async () => {
    await hydrateDesktopCredentials();
    assert.equal(projectCredentialsInKeychain(), false);
    assert.equal(projectCredentialsStoredLocally(), true);
    assert.deepEqual(useProjectCredentialStore.getState().values, {
      "project.geocoding.apiKey.mapbox": "saved-mapbox-geo",
      "project.env.VITE_TIANDITU_API_KEY": "saved-tianditu",
    });
    assert.equal(lookupProjectCredential("project.geocoding.apiKey.mapbox"), "saved-mapbox-geo");
    assert.equal(resolveGeocoderConfig({ providerId: "mapbox" }).apiKey, "saved-mapbox-geo");
  });

  it("persists new keys to localStorage and deletes cleared ones", async () => {
    const stored = await rememberProjectCredentials({
      "project.geocoding.apiKey.pelias": "pelias-key",
      "project.geocoding.apiKey.mapbox": "",
    });
    assert.equal(stored, true);
    assert.equal(
      storage.get(browserProjectCredentialKey("project.geocoding.apiKey.pelias")),
      "pelias-key",
    );
    assert.equal(
      storage.has(browserProjectCredentialKey("project.geocoding.apiKey.mapbox")),
      false,
    );
    assert.equal(resolveGeocoderConfig({ providerId: "pelias" }).apiKey, "pelias-key");
    assert.equal(resolveGeocoderConfig({ providerId: "mapbox" }).apiKey, undefined);
  });

  it("reports a failed localStorage write while keeping the value for this session", async () => {
    failSets = true;
    const stored = await rememberProjectCredentials({
      "project.geocoding.apiKey.google": "g-key",
      "project.env.VITE_TIANDITU_API_KEY": "",
    });
    failSets = false;
    assert.equal(stored, false);
    assert.deepEqual(useProjectCredentialStore.getState().failedAccounts, {
      "project.geocoding.apiKey.google": true,
    });
    assert.equal(
      storage.has(browserProjectCredentialKey("project.geocoding.apiKey.google")),
      false,
    );
    // An independent delete in the same batch still landed.
    assert.equal(
      storage.has(browserProjectCredentialKey("project.env.VITE_TIANDITU_API_KEY")),
      false,
    );
    assert.equal(lookupProjectCredential("project.geocoding.apiKey.google"), "g-key");

    // Writing a different account must not clear the failed account's warning.
    assert.equal(await rememberProjectCredentials({ "project.env.OTHER": "ok" }), true);
    assert.deepEqual(useProjectCredentialStore.getState().failedAccounts, {
      "project.geocoding.apiKey.google": true,
    });

    // Retrying the failed account clears its failure once it succeeds.
    assert.equal(
      await rememberProjectCredentials({ "project.geocoding.apiKey.google": "g-key" }),
      true,
    );
    assert.deepEqual(useProjectCredentialStore.getState().failedAccounts, {});
  });

  it("undoes an abandoned save's localStorage writes without clobbering another tab", async () => {
    assert.equal(await rememberProjectCredentials({ "project.env.SHARED": "orig" }), true);
    const changes = {
      "project.env.SHARED": "this-tab",
      "project.env.DELETED": "this-tab-del",
      "project.env.TEMP": "tmp",
    };
    const rollback = projectCredentialRollback(changes);
    assert.equal(await rememberProjectCredentials(changes), true);
    assert.equal(storage.get(browserProjectCredentialKey("project.env.TEMP")), "tmp");

    // Simulate another tab updating SHARED and deleting DELETED before cancel.
    storage.set(browserProjectCredentialKey("project.env.SHARED"), "other-tab");
    storage.delete(browserProjectCredentialKey("project.env.DELETED"));

    assert.equal(await rollbackProjectCredentials(rollback, changes), true);
    assert.equal(storage.get(browserProjectCredentialKey("project.env.SHARED")), "other-tab");
    assert.equal(lookupProjectCredential("project.env.SHARED"), "other-tab");
    assert.equal(lookupProjectCredential("project.env.DELETED"), undefined);
    assert.equal(storage.has(browserProjectCredentialKey("project.env.TEMP")), false);
  });

  it("reconciles failed browser writes out of memory on rollback", async () => {
    failSets = true;
    const changes = { "project.env.FAILED_SAVE": "ephemeral" };
    const rollback = projectCredentialRollback(changes);
    assert.equal(await rememberProjectCredentials(changes), false);
    failSets = false;
    assert.equal(lookupProjectCredential("project.env.FAILED_SAVE"), "ephemeral");

    assert.equal(await rollbackProjectCredentials(rollback, changes), true);
    assert.equal(lookupProjectCredential("project.env.FAILED_SAVE"), undefined);
    assert.deepEqual(useProjectCredentialStore.getState().failedAccounts, {});
  });

  it("syncs in-memory credentials from current localStorage on storage events", async () => {
    const key = browserProjectCredentialKey("project.geocoding.apiKey.mapbox");
    storage.set(key, "from-tab-a");
    for (const listener of storageListeners) {
      listener({ key, newValue: "from-tab-a" } as StorageEvent);
    }
    assert.equal(lookupProjectCredential("project.geocoding.apiKey.mapbox"), "from-tab-a");

    // Stale queued event (newValue="K") arriving after this tab already saved "L"
    // must read the live localStorage value ("L") instead of reverting to "K".
    assert.equal(
      await rememberProjectCredentials({ "project.geocoding.apiKey.mapbox": "from-this-tab" }),
      true,
    );
    for (const listener of storageListeners) {
      listener({ key, newValue: "stale-from-tab-a" } as StorageEvent);
    }
    assert.equal(lookupProjectCredential("project.geocoding.apiKey.mapbox"), "from-this-tab");

    // An unresolved failed-write status is preserved across unrelated storage events.
    failSets = true;
    assert.equal(
      await rememberProjectCredentials({ "project.geocoding.apiKey.mapbox": "unsaved" }),
      false,
    );
    failSets = false;
    assert.deepEqual(useProjectCredentialStore.getState().failedAccounts, {
      "project.geocoding.apiKey.mapbox": true,
    });

    storage.delete(key);
    for (const listener of storageListeners) {
      listener({ key, newValue: null } as StorageEvent);
    }
    assert.equal(lookupProjectCredential("project.geocoding.apiKey.mapbox"), undefined);
    assert.deepEqual(useProjectCredentialStore.getState().failedAccounts, {
      "project.geocoding.apiKey.mapbox": true,
    });

    // Reset state cleanly for any subsequent test.
    hydrateBrowserProjectCredentials();
  });
});

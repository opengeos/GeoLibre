import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

// Browser build harness (no Tauri runtime): tests session-only service
// credentials across DesktopSettings, project credentials, plugin credentials,
// saved PostGIS connections, Share OAuth, pagehide cleanup, and cross-tab sync.
const localStore = new Map<string, string>();
const sessionStore = new Map<string, string>();
const listeners = new Map<string, Set<EventListener>>();
let failRemovePattern: RegExp | null = null;
let failSetHandler: ((key: string, value: string, backing: Map<string, string>) => boolean) | null =
  null;

function createStorageMock(backing: Map<string, string>): Storage {
  return {
    get length() {
      return backing.size;
    },
    key: (index: number) => [...backing.keys()][index] ?? null,
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (failSetHandler?.(key, value, backing)) throw new Error(`set denied: ${key}`);
      backing.set(key, value);
    },
    removeItem: (key: string) => {
      if (failRemovePattern?.test(key)) throw new Error(`remove denied: ${key}`);
      backing.delete(key);
    },
    clear: () => {
      backing.clear();
    },
  };
}

const mockWindow = {
  localStorage: createStorageMock(localStore),
  sessionStorage: createStorageMock(sessionStore),
  addEventListener: (type: string, listener: EventListener) => {
    let set = listeners.get(type);
    if (!set) {
      set = new Set();
      listeners.set(type, set);
    }
    set.add(listener);
  },
  removeEventListener: (type: string, listener: EventListener) => {
    listeners.get(type)?.delete(listener);
  },
  dispatchEvent: (event: Event) => {
    const set = listeners.get(event.type);
    if (set) {
      for (const listener of [...set]) {
        listener(event);
      }
    }
    return true;
  },
};

(globalThis as { window?: unknown }).window = mockWindow;

const { BROWSER_CREDENTIAL_STORAGE_MODE_KEY, DESKTOP_SETTINGS_STORAGE_KEY } =
  await import("../apps/geolibre-desktop/src/lib/storage-keys");
const {
  credentialStorageLocation,
  setStoredBrowserCredentialStorageMode,
  syncBrowserCredentialStorageModeFromStorage,
  useBrowserCredentialStorageMode,
} = await import("../apps/geolibre-desktop/src/lib/credential-store");
const {
  clearSessionOnlyCredentials,
  installSessionOnlyUnloadCleanup,
  purgePersistedBrowserCredentialsOnStartup,
  switchBrowserCredentialStorageMode,
} = await import("../apps/geolibre-desktop/src/lib/browser-credential-mode");
const { normalizeDesktopSettings, serializeDesktopSettingsForStorage, useDesktopSettingsStore } =
  await import("../apps/geolibre-desktop/src/hooks/useDesktopSettings");
const { reconcileIncomingDesktopSettingsSync } =
  await import("../apps/geolibre-desktop/src/lib/desktop-settings-sync");
const {
  browserProjectCredentialKey,
  hydrateBrowserProjectCredentials,
  projectCredentialsStoredLocally,
  rememberProjectCredentials,
  rollbackProjectCredentials,
  useProjectCredentialStore,
} = await import("../apps/geolibre-desktop/src/lib/project-credentials");
const {
  PLUGIN_CREDENTIAL_BROWSER_KEY_PREFIX,
  clearSessionPluginCredentials,
  pluginCredentialHost,
} = await import("../apps/geolibre-desktop/src/lib/plugin-credentials");
const {
  POSTGRES_CONNECTIONS_STORAGE_KEY,
  clearSessionPostgresConnections,
  forgetPostgresConnection,
  readSavedPostgresConnections,
  rememberPostgresConnection,
} = await import("../apps/geolibre-desktop/src/lib/saved-postgres-connections");
const { clearSessionShareAuth } = await import("../apps/geolibre-desktop/src/lib/share-oauth");
const { savedMssqlSecret, setKeychainMssqlSecrets } =
  await import("../apps/geolibre-desktop/src/lib/saved-mssql-connections");
const { hydrateDesktopCredentials } =
  await import("../apps/geolibre-desktop/src/lib/credential-hydration");
const {
  createEmptyProject,
  lookupProjectCredential,
  redactProjectCredentials,
  splitProjectCredentials,
  useAppStore,
} = await import("@geolibre/core");

let disposeLifecycle: (() => void) | null = null;

function resetState() {
  failRemovePattern = null;
  failSetHandler = null;
  disposeLifecycle?.();
  disposeLifecycle = null;
  delete (mockWindow as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  delete (mockWindow as { __GEOLIBRE_RUNTIME_ENV__?: unknown }).__GEOLIBRE_RUNTIME_ENV__;
  localStore.clear();
  sessionStore.clear();
  setStoredBrowserCredentialStorageMode("browser");
  useBrowserCredentialStorageMode.setState({
    mode: "browser",
    purgeFailed: false,
    modePersistFailed: false,
  });
  useDesktopSettingsStore.getState().setDesktopSettings(normalizeDesktopSettings({}));
  useProjectCredentialStore.setState({ values: {}, failedAccounts: {}, browserWritable: true });
  hydrateBrowserProjectCredentials();
  clearSessionPluginCredentials();
  clearSessionPostgresConnections();
  clearSessionShareAuth();
  setKeychainMssqlSecrets({});
  useAppStore.setState({
    preferences: createEmptyProject("Session test").preferences,
  });
}

describe("browser session-only service credentials (issue #4183)", () => {
  beforeEach(() => {
    resetState();
  });

  afterEach(() => {
    resetState();
  });

  it("moves persisted browser credentials into memory and purges browser storage when switching to session-only mode", () => {
    // Seed persistent browser credentials across all supported stores.
    const settingsWithSecrets = normalizeDesktopSettings({
      language: "en",
      shareToken: "glb_live_token",
      cesiumIonToken: "cesium_live_token",
      mapboxAccessToken: "pk.live_mapbox",
      arcgisApiKey: "AAPT_live_arcgis",
      aiProfiles: [
        {
          id: "prof-openai",
          name: "Work OpenAI",
          provider: "openai",
          modelId: "gpt-4.1",
          fieldValues: { OPENAI_API_KEY: "sk-live-openai" },
        },
      ],
      s3Connections: [
        {
          id: "s3-1",
          name: "Private Data",
          source: "keys",
          buckets: ["private-bucket"],
          accessKeyId: "AKIAEXAMPLE",
          secretAccessKey: "s3-live-secret",
          sessionToken: "s3-live-session",
        },
      ],
    });
    useDesktopSettingsStore.getState().setDesktopSettings(settingsWithSecrets);
    localStore.set(
      DESKTOP_SETTINGS_STORAGE_KEY,
      serializeDesktopSettingsForStorage(settingsWithSecrets),
    );
    localStore.set(browserProjectCredentialKey("project.geocoding.apiKey.mapbox"), "geo-mapbox");
    localStore.set(browserProjectCredentialKey("project.env.CUSTOM_SECRET"), "env-secret");
    hydrateBrowserProjectCredentials();
    localStore.set(
      `${PLUGIN_CREDENTIAL_BROWSER_KEY_PREFIX}maplibre-gl-mapillary.access-token`,
      "ml-tok",
    );
    localStore.set("geolibre:huggingface-token", "hf-legacy");
    rememberPostgresConnection("postgresql://gis:secretpass@db.example.com:5432/geo");
    sessionStore.set(
      "geolibre-share-oauth:https://share.geolibre.app",
      JSON.stringify({ refreshToken: "rt-live" }),
    );

    // Switch to session-only mode.
    const result = switchBrowserCredentialStorageMode("session");
    assert.deepEqual(result, {
      mode: "session",
      storageCleanupFailed: false,
      modePersistFailed: false,
    });
    assert.equal(credentialStorageLocation(), "session");
    assert.equal(localStore.get(BROWSER_CREDENTIAL_STORAGE_MODE_KEY), "session");

    // Browser storage must no longer hold ANY credential values or secret-key markers.
    const storedSettingsRaw = localStore.get(DESKTOP_SETTINGS_STORAGE_KEY);
    assert.ok(storedSettingsRaw);
    assert.equal(storedSettingsRaw.includes("glb_live_token"), false);
    assert.equal(storedSettingsRaw.includes("cesium_live_token"), false);
    assert.equal(storedSettingsRaw.includes("pk.live_mapbox"), false);
    assert.equal(storedSettingsRaw.includes("AAPT_live_arcgis"), false);
    assert.equal(storedSettingsRaw.includes("sk-live-openai"), false);
    assert.equal(storedSettingsRaw.includes("OPENAI_API_KEY"), false);
    assert.equal(storedSettingsRaw.includes("s3-live-secret"), false);
    assert.equal(storedSettingsRaw.includes("s3-live-session"), false);
    const parsedStoredSettings = JSON.parse(storedSettingsRaw);
    assert.equal(parsedStoredSettings.aiProfiles[0].name, "Work OpenAI");
    assert.equal(parsedStoredSettings.aiProfiles[0].configuredSecretKeys, undefined);
    assert.equal(parsedStoredSettings.s3Connections[0].name, "Private Data");

    assert.equal(
      localStore.has(browserProjectCredentialKey("project.geocoding.apiKey.mapbox")),
      false,
    );
    assert.equal(localStore.has(browserProjectCredentialKey("project.env.CUSTOM_SECRET")), false);
    assert.equal(
      localStore.has(`${PLUGIN_CREDENTIAL_BROWSER_KEY_PREFIX}maplibre-gl-mapillary.access-token`),
      false,
    );
    assert.equal(localStore.has("geolibre:huggingface-token"), false);
    assert.equal(localStore.has(POSTGRES_CONNECTIONS_STORAGE_KEY), false);
    assert.equal(sessionStore.has("geolibre-share-oauth:https://share.geolibre.app"), false);

    // Active credentials remain available in memory for the current page session.
    const liveSettings = useDesktopSettingsStore.getState().desktopSettings;
    assert.equal(liveSettings.shareToken, "glb_live_token");
    assert.equal(liveSettings.mapboxAccessToken, "pk.live_mapbox");
    assert.equal(liveSettings.aiProfiles[0].fieldValues.OPENAI_API_KEY, "sk-live-openai");
    assert.equal(liveSettings.s3Connections[0].secretAccessKey, "s3-live-secret");
    assert.equal(lookupProjectCredential("project.geocoding.apiKey.mapbox"), "geo-mapbox");
    assert.equal(lookupProjectCredential("project.env.CUSTOM_SECRET"), "env-secret");
    assert.equal(pluginCredentialHost.location(), "session");
    assert.equal(pluginCredentialHost.get("access-token", "maplibre-gl-mapillary"), "ml-tok");
    assert.equal(pluginCredentialHost.get("token", "maplibre-gl-huggingface"), "hf-legacy");
    assert.deepEqual(readSavedPostgresConnections(), [
      "postgresql://gis:secretpass@db.example.com:5432/geo",
    ]);
  });

  it("keeps new writes strictly in memory and out of localStorage and saved project files", async () => {
    switchBrowserCredentialStorageMode("session");

    // 1. Desktop settings serialization strips secrets.
    const nextSettings = normalizeDesktopSettings({
      shareToken: "glb_session",
      cesiumIonToken: "cesium_session",
      mapboxAccessToken: "pk.session",
      arcgisApiKey: "AAPT_session",
    });
    const serialized = serializeDesktopSettingsForStorage(nextSettings);
    assert.equal(serialized.includes("glb_session"), false);
    assert.equal(serialized.includes("cesium_session"), false);
    assert.equal(serialized.includes("pk.session"), false);
    assert.equal(serialized.includes("AAPT_session"), false);

    // 2. Project credentials stay in memory and are stripped out of project files.
    assert.equal(projectCredentialsStoredLocally(), true);
    const savedProjectCreds = await rememberProjectCredentials({
      "project.geocoding.apiKey.pelias": "pelias-session",
      "project.env.API_SECRET": "api-session",
    });
    assert.equal(savedProjectCreds, true);
    assert.equal(
      localStore.has(browserProjectCredentialKey("project.geocoding.apiKey.pelias")),
      false,
    );
    assert.equal(localStore.has(browserProjectCredentialKey("project.env.API_SECRET")), false);
    assert.equal(lookupProjectCredential("project.geocoding.apiKey.pelias"), "pelias-session");

    const project = createEmptyProject("Session save");
    project.preferences.geocoding.apiKeys = { mapbox: "pk.project-session" };
    project.preferences.environmentVariables = [
      { key: "SECRET_TOKEN", value: "top-secret", enabled: true },
      { key: "PUBLIC_FLAG", value: "visible", enabled: true, secret: false },
    ];
    const split = splitProjectCredentials(project);
    assert.equal(await rememberProjectCredentials(split.secrets), true);
    assert.deepEqual(split.project.preferences.geocoding.apiKeys, {});
    assert.equal(split.project.preferences.environmentVariables[0].value, "");
    assert.equal(split.project.preferences.environmentVariables[1].value, "visible");
    assert.equal(
      localStore.has(browserProjectCredentialKey("project.geocoding.apiKey.mapbox")),
      false,
    );
    assert.equal(localStore.has(browserProjectCredentialKey("project.env.SECRET_TOKEN")), false);

    // Rollback works cleanly in memory without touching localStorage.
    assert.equal(
      await rollbackProjectCredentials(
        { "project.env.SECRET_TOKEN": "" },
        { "project.env.SECRET_TOKEN": "top-secret" },
      ),
      true,
    );
    assert.equal(lookupProjectCredential("project.env.SECRET_TOKEN"), undefined);

    // Existing project redaction still works unchanged for sharing and exports.
    const redacted = redactProjectCredentials(project);
    assert.ok(redacted.redactedCount >= 2);
    assert.deepEqual(redacted.project.preferences.geocoding.apiKeys, {});

    // 3. Plugin credentials stay in memory, return false from set(), and never read/write localStorage.
    localStore.set("geolibre:huggingface-token", "should-not-be-read");
    assert.equal(pluginCredentialHost.get("token", "maplibre-gl-huggingface"), "");
    assert.equal(pluginCredentialHost.set("api-key", "ext-session", "ext-plugin"), false);
    assert.equal(pluginCredentialHost.get("api-key", "ext-plugin"), "ext-session");
    assert.equal(
      localStore.has(`${PLUGIN_CREDENTIAL_BROWSER_KEY_PREFIX}ext-plugin.api-key`),
      false,
    );

    // 4. Saved PostGIS connections stay in memory only.
    const dsn = "postgresql://user:pass@localhost:5432/gis";
    assert.deepEqual(rememberPostgresConnection(dsn), [dsn]);
    assert.equal(localStore.has(POSTGRES_CONNECTIONS_STORAGE_KEY), false);
    assert.deepEqual(readSavedPostgresConnections(), [dsn]);
    const forgotten = forgetPostgresConnection(dsn);
    assert.deepEqual(forgotten.connections, []);
    assert.equal(await forgotten.credentialDeleted, true);
    assert.deepEqual(readSavedPostgresConnections(), []);
  });

  it("clears all in-memory credentials on pagehide without registering unload or dropping non-secret runtime env", async () => {
    disposeLifecycle = installSessionOnlyUnloadCleanup();
    assert.equal(listeners.get("unload")?.size ?? 0, 0);
    assert.equal(listeners.get("pagehide")?.size ?? 0, 1);
    switchBrowserCredentialStorageMode("session");

    useDesktopSettingsStore.getState().setDesktopSettings(
      normalizeDesktopSettings({
        shareToken: "glb_ephemeral",
        mapboxAccessToken: "pk.ephemeral",
        aiProfiles: [
          {
            id: "prof-1",
            name: "Anthropic",
            provider: "anthropic",
            modelId: "claude-sonnet-4-5",
            fieldValues: { ANTHROPIC_API_KEY: "sk-ant-ephemeral" },
          },
        ],
        s3Connections: [
          {
            id: "s3-1",
            name: "Bucket",
            source: "keys",
            buckets: ["b"],
            accessKeyId: "AKIA",
            secretAccessKey: "secret-ephemeral",
            sessionToken: "sess-ephemeral",
          },
        ],
      }),
    );
    await rememberProjectCredentials({ "project.env.MY_KEY": "my-secret" });
    useAppStore.setState((state) => ({
      preferences: {
        ...state.preferences,
        geocoding: { ...state.preferences.geocoding, apiKeys: { custom: "inline-geo-secret" } },
        environmentVariables: [
          { key: "SECRET_VAR", value: "inline-env-secret", enabled: true },
          { key: "NON_SECRET", value: "keep-me", enabled: true, secret: false },
        ],
      },
    }));
    pluginCredentialHost.set("token", "plugin-ephemeral", "maplibre-gl-huggingface");
    rememberPostgresConnection("postgresql://u:p@host/db");
    setKeychainMssqlSecrets({ "id-1": { password: "mssql-password" } });
    (mockWindow as { __GEOLIBRE_RUNTIME_ENV__?: Record<string, string> }).__GEOLIBRE_RUNTIME_ENV__ =
      {
        VITE_MAPBOX_ACCESS_TOKEN: "pk.ephemeral",
        VITE_GEOCODER_API_KEY: "geo-ephemeral",
        ANTHROPIC_API_KEY: "sk-ant-ephemeral",
        MY_KEY: "my-secret",
        SECRET_VAR: "inline-env-secret",
        VITE_GEOCODER_PROVIDER: "nominatim",
        NON_SECRET: "keep-me",
        OLLAMA_BASE_URL: "http://localhost:11434",
      };

    // Simulate pagehide (navigation / tab close / bfcache).
    mockWindow.dispatchEvent(new Event("pagehide"));

    const afterSettings = useDesktopSettingsStore.getState().desktopSettings;
    assert.equal(afterSettings.shareToken, "");
    assert.equal(afterSettings.mapboxAccessToken, "");
    assert.equal(afterSettings.aiProfiles[0].fieldValues.ANTHROPIC_API_KEY, undefined);
    assert.equal(afterSettings.s3Connections[0].secretAccessKey, "");
    assert.equal(afterSettings.s3Connections[0].sessionToken, "");
    assert.equal(lookupProjectCredential("project.env.MY_KEY"), undefined);
    assert.deepEqual(useAppStore.getState().preferences.geocoding.apiKeys, {});
    assert.equal(useAppStore.getState().preferences.environmentVariables[0].value, "");
    assert.equal(useAppStore.getState().preferences.environmentVariables[1].value, "keep-me");
    assert.equal(pluginCredentialHost.get("token", "maplibre-gl-huggingface"), "");
    assert.deepEqual(readSavedPostgresConnections(), []);
    assert.equal(savedMssqlSecret("id-1"), undefined);
    // Secret runtime env entries are wiped while non-secret values survive for bfcache restore.
    assert.deepEqual(
      (mockWindow as { __GEOLIBRE_RUNTIME_ENV__?: Record<string, string> })
        .__GEOLIBRE_RUNTIME_ENV__,
      {
        VITE_GEOCODER_PROVIDER: "nominatim",
        NON_SECRET: "keep-me",
        OLLAMA_BASE_URL: "http://localhost:11434",
      },
    );
  });

  it("starts clean and purges leftover browser credentials on startup when session-only mode is already set", async () => {
    localStore.set(BROWSER_CREDENTIAL_STORAGE_MODE_KEY, "session");
    localStore.set(
      DESKTOP_SETTINGS_STORAGE_KEY,
      JSON.stringify(normalizeDesktopSettings({ mapboxAccessToken: "pk.leftover" })),
    );
    localStore.set(browserProjectCredentialKey("project.env.LEFTOVER"), "leftover-secret");
    localStore.set(`${PLUGIN_CREDENTIAL_BROWSER_KEY_PREFIX}test.tok`, "plugin-leftover");
    localStore.set(POSTGRES_CONNECTIONS_STORAGE_KEY, JSON.stringify(["postgresql://u:p@h/d"]));
    sessionStore.set(
      "geolibre-share-oauth:https://share.geolibre.app",
      JSON.stringify({ refreshToken: "rt-leftover" }),
    );
    syncBrowserCredentialStorageModeFromStorage();

    await hydrateDesktopCredentials();
    assert.equal(credentialStorageLocation(), "session");
    assert.equal(lookupProjectCredential("project.env.LEFTOVER"), undefined);
    assert.equal(pluginCredentialHost.get("tok", "test"), "");
    assert.deepEqual(readSavedPostgresConnections(), []);
    assert.equal(localStore.has(browserProjectCredentialKey("project.env.LEFTOVER")), false);
    assert.equal(localStore.has(`${PLUGIN_CREDENTIAL_BROWSER_KEY_PREFIX}test.tok`), false);
    assert.equal(localStore.has(POSTGRES_CONNECTIONS_STORAGE_KEY), false);
    assert.equal(sessionStore.has("geolibre-share-oauth:https://share.geolibre.app"), false);
    assert.equal(localStore.get(DESKTOP_SETTINGS_STORAGE_KEY)?.includes("pk.leftover"), false);
  });

  it("flushes in-memory credentials back to browser storage when switching back from session-only", async () => {
    switchBrowserCredentialStorageMode("session");
    useDesktopSettingsStore
      .getState()
      .setDesktopSettings(normalizeDesktopSettings({ mapboxAccessToken: "pk.roundtrip" }));
    await rememberProjectCredentials({ "project.env.ROUNDTRIP": "rt-val" });
    pluginCredentialHost.set("tok", "plugin-rt", "test-plugin");
    rememberPostgresConnection("postgresql://u:p@host/rt");

    const back = switchBrowserCredentialStorageMode("browser");
    assert.deepEqual(back, {
      mode: "browser",
      storageCleanupFailed: false,
      modePersistFailed: false,
    });
    assert.equal(credentialStorageLocation(), "browser");
    assert.equal(localStore.get(BROWSER_CREDENTIAL_STORAGE_MODE_KEY), "browser");
    assert.ok(localStore.get(DESKTOP_SETTINGS_STORAGE_KEY)?.includes("pk.roundtrip"));
    assert.equal(localStore.get(browserProjectCredentialKey("project.env.ROUNDTRIP")), "rt-val");
    assert.equal(
      localStore.get(`${PLUGIN_CREDENTIAL_BROWSER_KEY_PREFIX}test-plugin.tok`),
      "plugin-rt",
    );
    assert.deepEqual(readSavedPostgresConnections(), ["postgresql://u:p@host/rt"]);
  });

  it("preserves this tab's session-only secrets during cross-tab storage sync unless endpoint/identity changed", () => {
    const current = normalizeDesktopSettings({
      language: "en",
      mapboxAccessToken: "pk.tab-a",
      aiProfiles: [
        {
          id: "p1",
          name: "Custom",
          provider: "custom",
          modelId: "m1",
          fieldValues: {
            OPENAI_COMPATIBLE_BASE_URL: "https://api.example.com/v1",
            OPENAI_COMPATIBLE_API_KEY: "sk-custom-a",
          },
        },
        {
          id: "p2",
          name: "OpenAI",
          provider: "openai",
          modelId: "gpt-4.1",
          fieldValues: { OPENAI_API_KEY: "sk-openai-a" },
        },
      ],
      s3Connections: [
        {
          id: "s1",
          name: "MinIO",
          source: "keys",
          buckets: ["b1"],
          endpoint: "https://s3.example.com",
          accessKeyId: "AKIA1",
          secretAccessKey: "secret-1",
          sessionToken: "tok-1",
        },
      ],
    });
    // Another tab changes language, keeps p2 identical, changes p1's custom URL, and rotates s1's endpoint.
    const incoming = normalizeDesktopSettings({
      language: "fr",
      aiProfiles: [
        {
          id: "p1",
          name: "Custom",
          provider: "custom",
          modelId: "m1",
          fieldValues: {
            OPENAI_COMPATIBLE_BASE_URL: "https://other.example.net/v1",
          },
        },
        {
          id: "p2",
          name: "OpenAI renamed",
          provider: "openai",
          modelId: "gpt-4.1",
          fieldValues: {},
        },
      ],
      s3Connections: [
        {
          id: "s1",
          name: "MinIO",
          source: "keys",
          buckets: ["b1"],
          endpoint: "https://different-s3.example.net",
          accessKeyId: "AKIA1",
        },
      ],
    });

    const { merged } = reconcileIncomingDesktopSettingsSync({
      current,
      incoming,
      storageLocation: "session",
      persistedUiProfileBaseline: null,
    });
    assert.equal(merged.language, "fr");
    assert.equal(merged.mapboxAccessToken, "pk.tab-a");
    assert.equal(merged.aiProfiles[1].name, "OpenAI renamed");
    assert.equal(merged.aiProfiles[1].fieldValues.OPENAI_API_KEY, "sk-openai-a");
    // Endpoint changed on custom AI profile and S3 connection: cached secrets must NOT carry over.
    assert.equal(merged.aiProfiles[0].fieldValues.OPENAI_COMPATIBLE_API_KEY, undefined);
    assert.equal(merged.s3Connections[0].secretAccessKey, "");
    assert.equal(merged.s3Connections[0].sessionToken, "");
  });

  it("reports cleanup failure if removing a previously stored browser key throws", () => {
    localStore.set(browserProjectCredentialKey("project.env.STUCK"), "stuck");
    localStore.set(POSTGRES_CONNECTIONS_STORAGE_KEY, JSON.stringify(["postgresql://u:p@h/d"]));
    failRemovePattern = /^geolibre\.projectCredential\./;

    const result = switchBrowserCredentialStorageMode("session");
    assert.equal(result.mode, "session");
    assert.equal(result.storageCleanupFailed, true);
    assert.equal(useBrowserCredentialStorageMode.getState().purgeFailed, true);
    // Other stores were still purged.
    assert.equal(localStore.has(POSTGRES_CONNECTIONS_STORAGE_KEY), false);

    failRemovePattern = null;
    assert.equal(purgePersistedBrowserCredentialsOnStartup(), true);
    assert.equal(useBrowserCredentialStorageMode.getState().purgeFailed, false);
  });

  it("retries persisting session mode after purging credentials frees quota, and reports modePersistFailed if writes stay blocked", () => {
    // 1. Quota full before purge: first mode write fails, purge frees space, retry succeeds.
    localStore.set(browserProjectCredentialKey("project.env.LARGE"), "x".repeat(64));
    let modeAttempts = 0;
    failSetHandler = (key, _value, backing) => {
      if (backing === localStore && key === BROWSER_CREDENTIAL_STORAGE_MODE_KEY) {
        modeAttempts += 1;
        return modeAttempts === 1;
      }
      return false;
    };

    const recovered = switchBrowserCredentialStorageMode("session");
    assert.deepEqual(recovered, {
      mode: "session",
      storageCleanupFailed: false,
      modePersistFailed: false,
    });
    assert.equal(modeAttempts, 2);
    assert.equal(localStore.get(BROWSER_CREDENTIAL_STORAGE_MODE_KEY), "session");
    assert.equal(useBrowserCredentialStorageMode.getState().modePersistFailed, false);

    // 2. Storage permanently unwritable: modePersistFailed is surfaced while session stays in memory.
    switchBrowserCredentialStorageMode("browser");
    failSetHandler = (key, _value, backing) =>
      backing === localStore && key === BROWSER_CREDENTIAL_STORAGE_MODE_KEY;
    const failed = switchBrowserCredentialStorageMode("session");
    assert.deepEqual(failed, {
      mode: "session",
      storageCleanupFailed: false,
      modePersistFailed: true,
    });
    assert.equal(credentialStorageLocation(), "session");
    assert.equal(useBrowserCredentialStorageMode.getState().modePersistFailed, true);
  });

  it("syncs mode across tabs, purges sibling tab sessionStorage on session switch, and ignores localStorage.clear()", async () => {
    disposeLifecycle = installSessionOnlyUnloadCleanup();
    assert.equal(credentialStorageLocation(), "browser");

    // Seed per-tab Share OAuth refresh token in this tab's sessionStorage.
    sessionStore.set(
      "geolibre-share-oauth:https://share.geolibre.app",
      JSON.stringify({ refreshToken: "rt-sibling-tab" }),
    );

    localStore.set(BROWSER_CREDENTIAL_STORAGE_MODE_KEY, "session");
    const event = Object.assign(new Event("storage"), {
      key: BROWSER_CREDENTIAL_STORAGE_MODE_KEY,
      newValue: "session",
    });
    mockWindow.dispatchEvent(event);
    assert.equal(credentialStorageLocation(), "session");
    // Sibling tab's sessionStorage token must be purged while the active sign-in moves to memory.
    assert.equal(sessionStore.has("geolibre-share-oauth:https://share.geolibre.app"), false);

    // Enter session-only credentials in this tab while another tab has a separate key in localStorage.
    await rememberProjectCredentials({ "project.geocoding.apiKey.pelias": "pelias-this-tab" });
    pluginCredentialHost.set("tok", "plugin-this-tab", "cross-tab-plugin");
    rememberPostgresConnection("postgresql://u:p@host/this-tab");

    // Another tab calling localStorage.clear() (`event.key === null`) must NOT revert
    // this tab to browser mode or flush its in-memory session-only secrets into localStorage.
    localStore.clear();
    const clearEvent = Object.assign(new Event("storage"), {
      key: null,
      newValue: null,
    });
    mockWindow.dispatchEvent(clearEvent);
    assert.equal(credentialStorageLocation(), "session");
    assert.equal(
      localStore.has(browserProjectCredentialKey("project.geocoding.apiKey.pelias")),
      false,
    );
    assert.equal(
      localStore.has(`${PLUGIN_CREDENTIAL_BROWSER_KEY_PREFIX}cross-tab-plugin.tok`),
      false,
    );
    assert.equal(localStore.has(POSTGRES_CONNECTIONS_STORAGE_KEY), false);

    // Explicit switch back to `"browser"` in another tab flushes and preserves this tab's keys.
    localStore.set(browserProjectCredentialKey("project.geocoding.apiKey.mapbox"), "mapbox-other");
    localStore.set(BROWSER_CREDENTIAL_STORAGE_MODE_KEY, "browser");
    const backEvent = Object.assign(new Event("storage"), {
      key: BROWSER_CREDENTIAL_STORAGE_MODE_KEY,
      newValue: "browser",
    });
    mockWindow.dispatchEvent(backEvent);
    assert.equal(credentialStorageLocation(), "browser");
    assert.equal(lookupProjectCredential("project.geocoding.apiKey.pelias"), "pelias-this-tab");
    assert.equal(lookupProjectCredential("project.geocoding.apiKey.mapbox"), "mapbox-other");
    assert.equal(
      localStore.get(browserProjectCredentialKey("project.geocoding.apiKey.pelias")),
      "pelias-this-tab",
    );
    assert.equal(
      localStore.get(`${PLUGIN_CREDENTIAL_BROWSER_KEY_PREFIX}cross-tab-plugin.tok`),
      "plugin-this-tab",
    );
    assert.deepEqual(readSavedPostgresConnections(), ["postgresql://u:p@host/this-tab"]);
    // The Share OAuth refresh token snapshotted earlier is also flushed back cleanly.
    assert.equal(
      sessionStore.get("geolibre-share-oauth:https://share.geolibre.app"),
      JSON.stringify({ refreshToken: "rt-sibling-tab" }),
    );
  });

  it("keeps desktop Tauri keychain behavior unchanged even when session mode is set in localStorage", () => {
    localStore.set(BROWSER_CREDENTIAL_STORAGE_MODE_KEY, "session");
    Object.defineProperty(mockWindow, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {},
    });
    assert.equal(credentialStorageLocation(), "keychain");
    assert.deepEqual(switchBrowserCredentialStorageMode("session"), {
      mode: "browser",
      storageCleanupFailed: false,
      modePersistFailed: false,
    });
    // clearSessionOnlyCredentials is a no-op on desktop.
    useDesktopSettingsStore
      .getState()
      .setDesktopSettings(normalizeDesktopSettings({ mapboxAccessToken: "pk.desktop" }));
    clearSessionOnlyCredentials();
    assert.equal(
      useDesktopSettingsStore.getState().desktopSettings.mapboxAccessToken,
      "pk.desktop",
    );
  });
});

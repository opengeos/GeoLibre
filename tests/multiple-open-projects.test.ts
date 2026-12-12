import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildNewWindowUrl,
  createOrderedProjectPathRegistrar,
  formatWorkspaceWindowTitle,
  isNewWindowQuery,
  NEW_WINDOW_QUERY_PARAM,
  NEW_WINDOW_QUERY_VALUE,
} from "../apps/geolibre-desktop/src/lib/project-window";
import {
  initialNativeProjectPath,
  isBlankNewWindowLaunch,
  resetNativeProjectOpenStateForTests,
} from "../apps/geolibre-desktop/src/lib/native-project-open";
import { normalizeDesktopSettings } from "../apps/geolibre-desktop/src/hooks/useDesktopSettings";
import {
  aiProfileSecretAccount,
  mergeDesktopSettingsSecrets,
  s3ConnectionSecretAccount,
  splitDesktopSettingsSecrets,
} from "../apps/geolibre-desktop/src/lib/desktop-settings-secrets";
import {
  mergeDeferredListById,
  reconcileIncomingDesktopSettingsSync,
  reconcileOutgoingDesktopSettingsPersist,
} from "../apps/geolibre-desktop/src/lib/desktop-settings-sync";
import { createS3Connection } from "../apps/geolibre-desktop/src/lib/s3-connections";

describe("multiple open projects helpers (#3983)", () => {
  it("recognizes windowMode=new query strings", () => {
    assert.equal(isNewWindowQuery(`?${NEW_WINDOW_QUERY_PARAM}=${NEW_WINDOW_QUERY_VALUE}`), true);
    assert.equal(isNewWindowQuery("?locale=de&windowMode=new"), true);
    assert.equal(isNewWindowQuery("?windowMode=file"), false);
    assert.equal(isNewWindowQuery(""), false);
  });

  it("builds clean blank and project-targeted new window URLs", () => {
    const blank = buildNewWindowUrl(
      "https://geolibre.app/?project_url=https://example.com/a.geolibre&add=wms&serviceUrl=https://example.org/wms&tool=viewshed&locale=fr&lat=47&lon=8#section",
    );
    const blankUrl = new URL(blank);
    assert.equal(blankUrl.searchParams.get("windowMode"), "new");
    assert.equal(blankUrl.searchParams.get("project_url"), null);
    assert.equal(blankUrl.searchParams.get("add"), null);
    assert.equal(blankUrl.searchParams.get("serviceUrl"), null);
    assert.equal(blankUrl.searchParams.get("tool"), null);
    assert.equal(blankUrl.searchParams.get("lat"), null);
    assert.equal(blankUrl.searchParams.get("locale"), "fr");
    assert.equal(blankUrl.hash, "");

    const bare = buildNewWindowUrl("https://geolibre.app/?https://example.com/a.geolibre");
    assert.equal(new URL(bare).search, "?windowMode=new");

    const bareWithQuery = buildNewWindowUrl(
      "https://geolibre.app/?https://example.com/a.geolibre?token=x&locale=de",
    );
    const bareWithQueryUrl = new URL(bareWithQuery);
    assert.equal(bareWithQueryUrl.searchParams.get("windowMode"), "new");
    assert.equal(bareWithQueryUrl.searchParams.get("locale"), "de");
    assert.equal(bareWithQuery.includes("example.com"), false);

    const encodedBare = buildNewWindowUrl(
      "https://geolibre.app/?https%3A%2F%2Fexample.com%2Fa.geolibre&locale=fr",
    );
    const encodedBareUrl = new URL(encodedBare);
    assert.equal(encodedBareUrl.searchParams.get("windowMode"), "new");
    assert.equal(encodedBareUrl.searchParams.get("locale"), "fr");
    assert.equal(encodedBare.includes("example.com"), false);

    const targeted = buildNewWindowUrl(
      "https://geolibre.app/?windowMode=new&data=https://example.com/layer.geojson",
      "https://example.com/b.geolibre",
    );
    const targetedUrl = new URL(targeted);
    assert.equal(targetedUrl.searchParams.get("url"), "https://example.com/b.geolibre");
    assert.equal(targetedUrl.searchParams.get("windowMode"), null);
    assert.equal(targetedUrl.searchParams.get("data"), null);
  });

  it("formats workspace window titles with dirty markers", () => {
    assert.equal(
      formatWorkspaceWindowTitle("Zurich Analysis", false, "GeoLibre Desktop"),
      "Zurich Analysis - GeoLibre Desktop",
    );
    assert.equal(
      formatWorkspaceWindowTitle("Zurich Analysis", true, "GeoLibre Desktop"),
      "Zurich Analysis * - GeoLibre Desktop",
    );
    assert.equal(formatWorkspaceWindowTitle("  ", false, "GeoLibre"), "GeoLibre");
    assert.equal(
      formatWorkspaceWindowTitle("Untitled Project", false, "Acme Maps", {
        omitDefaultUntitled: true,
      }),
      "Acme Maps",
    );
    assert.equal(
      formatWorkspaceWindowTitle("Untitled Project", true, "Acme Maps", {
        omitDefaultUntitled: true,
      }),
      "Untitled Project * - Acme Maps",
    );
    assert.equal(
      formatWorkspaceWindowTitle("Untitled Project", false, "GeoLibre Desktop"),
      "Untitled Project - GeoLibre Desktop",
    );
  });

  it("tracks blank new-window and targeted-file native launch states", () => {
    resetNativeProjectOpenStateForTests({ blankNewWindow: true, isPrimary: false });
    assert.equal(isBlankNewWindowLaunch(), true);
    assert.equal(initialNativeProjectPath(), null);

    resetNativeProjectOpenStateForTests({
      startupPath: "/tmp/second.geolibre",
      blankNewWindow: false,
      isPrimary: false,
    });
    assert.equal(isBlankNewWindowLaunch(), false);
    assert.equal(initialNativeProjectPath(), "/tmp/second.geolibre");

    resetNativeProjectOpenStateForTests();
    assert.equal(isBlankNewWindowLaunch(), false);
    assert.equal(initialNativeProjectPath(), null);
  });

  it("merges cross-window deferred settings lists by ID using 3-way signatures", () => {
    type Item = { id: string; name: string };
    const sig = (item: Item) => JSON.stringify(item);

    // Window A renamed P -> P-renamed, deleted D, and added deferred X.
    // Window B still had [P, D, E] in memory, then edited E -> E-local and added Y.
    const baseline: Item[] = [
      { id: "p", name: "P-renamed" },
      { id: "e", name: "E" },
      { id: "x", name: "X-deferred" },
    ];
    const previous: Item[] = [
      { id: "p", name: "P" },
      { id: "d", name: "D" },
      { id: "e", name: "E" },
    ];
    const next: Item[] = [
      { id: "p", name: "P" },
      { id: "d", name: "D" },
      { id: "e", name: "E-local" },
      { id: "y", name: "Y-added" },
    ];

    const merged = mergeDeferredListById(baseline, previous, next, sig);
    assert.deepEqual(merged, [
      { id: "p", name: "P-renamed" },
      { id: "e", name: "E-local" },
      { id: "x", name: "X-deferred" },
      { id: "y", name: "Y-added" },
    ]);

    // Local deletion removes E while keeping deferred X.
    const afterDelete = mergeDeferredListById(baseline, previous, [{ id: "p", name: "P" }], sig);
    assert.deepEqual(afterDelete, [
      { id: "p", name: "P-renamed" },
      { id: "x", name: "X-deferred" },
    ]);
  });

  it("serializes per-window project-path registrations in FIFO order", async () => {
    const completed: Array<string | null> = [];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const register = createOrderedProjectPathRegistrar(async (path) => {
      if (path === "/tmp/a.geolibre") {
        await firstBlocked;
      }
      completed.push(path);
    });

    const first = register("/tmp/a.geolibre");
    const second = register("/tmp/b.geolibre");
    await Promise.resolve();
    assert.deepEqual(completed, []);

    releaseFirst();
    await Promise.all([first, second]);
    assert.deepEqual(completed, ["/tmp/a.geolibre", "/tmp/b.geolibre"]);
  });

  it("defers authenticated custom AI profiles with optional keys while accepting keyless ones", () => {
    const workingDefault = {
      id: "prof-openai",
      name: "OpenAI",
      provider: "openai" as const,
      modelId: "gpt-4o",
      fieldValues: { OPENAI_API_KEY: "sk-local" },
    };
    const current = normalizeDesktopSettings({
      aiProfiles: [workingDefault],
      defaultAiProfileId: workingDefault.id,
    });

    // Window A creates an authenticated custom profile with an optional key and
    // sets it as default. Splitting secrets strips the key value and records the
    // non-secret `configuredSecretKeys` marker.
    const authCustom = {
      id: "prof-custom-auth",
      name: "Corp Proxy",
      provider: "custom" as const,
      modelId: "corp-1",
      fieldValues: {
        OPENAI_COMPATIBLE_BASE_URL: "https://llm.corp.example/v1",
        OPENAI_COMPATIBLE_MODEL: "corp-1",
        OPENAI_COMPATIBLE_API_KEY: "sk-corp-secret",
      },
    };
    const keylessCustom = {
      id: "prof-custom-local",
      name: "Local vLLM",
      provider: "custom" as const,
      modelId: "qwen",
      fieldValues: {
        OPENAI_COMPATIBLE_BASE_URL: "http://localhost:8000/v1",
        OPENAI_COMPATIBLE_MODEL: "qwen",
      },
    };
    const { publicSettings: persistedByA } = splitDesktopSettingsSecrets({
      ...current,
      aiProfiles: [workingDefault, authCustom, keylessCustom],
      defaultAiProfileId: authCustom.id,
    });
    assert.equal(persistedByA.aiProfiles[1].fieldValues.OPENAI_COMPATIBLE_API_KEY, undefined);
    assert.deepEqual(persistedByA.aiProfiles[1].configuredSecretKeys, [
      "OPENAI_COMPATIBLE_API_KEY",
    ]);
    assert.equal(persistedByA.aiProfiles[2].configuredSecretKeys, undefined);

    // Round-trip through JSON + normalizeDesktopSettings as localStorage does.
    const incoming = normalizeDesktopSettings(JSON.parse(JSON.stringify(persistedByA)));
    const synced = reconcileIncomingDesktopSettingsSync({
      current,
      incoming,
      storageLocation: "keychain",
      persistedUiProfileBaseline: null,
    });

    // Authenticated custom profile is deferred; working default is retained;
    // intentionally keyless custom profile is accepted immediately.
    assert.deepEqual(
      synced.merged.aiProfiles.map((p) => p.id),
      [workingDefault.id, keylessCustom.id],
    );
    assert.equal(synced.merged.defaultAiProfileId, workingDefault.id);
    assert.ok(synced.baselines.aiProfiles);
    assert.equal(synced.baselines.aiProfiles?.defaultAiProfileId, authCustom.id);

    // If a new window hydrates before the keychain write finishes (missing
    // account), mergeDesktopSettingsSecrets preserves configuredSecretKeys so
    // mount-time saves do not advertise the profile as intentionally keyless.
    const missedHydration = mergeDesktopSettingsSecrets(incoming, {});
    const unhydratedCustom = missedHydration.aiProfiles.find((p) => p.id === authCustom.id);
    assert.deepEqual(unhydratedCustom?.configuredSecretKeys, ["OPENAI_COMPATIBLE_API_KEY"]);
    const reserialized = splitDesktopSettingsSecrets(missedHydration).publicSettings;
    assert.deepEqual(
      reserialized.aiProfiles.find((p) => p.id === authCustom.id)?.configuredSecretKeys,
      ["OPENAI_COMPATIBLE_API_KEY"],
    );
  });

  it("preserves rotated S3 accessKeyId in baseline on public edits and rewrites full local credential tuple on token edits", () => {
    const connB = {
      ...createS3Connection("s3-1", "Data"),
      source: "keys" as const,
      accessKeyId: "AKIA_K1",
      secretAccessKey: "SECRET_S1",
      sessionToken: "",
      buckets: ["bucket-a"],
    };
    const currentB = normalizeDesktopSettings({
      s3Connections: [connB],
    });

    // Window A rotates s3-1 from K1/S1 to K2/S2 and persists public settings.
    const connARotated = {
      ...connB,
      accessKeyId: "AKIA_K2",
      secretAccessKey: "SECRET_S2",
    };
    const { publicSettings: persistedByA } = splitDesktopSettingsSecrets({
      ...currentB,
      s3Connections: [connARotated],
    });
    const incoming = normalizeDesktopSettings(JSON.parse(JSON.stringify(persistedByA)));

    const synced = reconcileIncomingDesktopSettingsSync({
      current: currentB,
      incoming,
      storageLocation: "keychain",
      persistedUiProfileBaseline: null,
    });

    // Window B defers the rotation and retains matching K1/S1 in memory.
    assert.equal(synced.merged.s3Connections[0].accessKeyId, "AKIA_K1");
    assert.equal(synced.merged.s3Connections[0].secretAccessKey, "SECRET_S1");
    assert.equal(synced.baselines.s3Connections?.[0].accessKeyId, "AKIA_K2");

    // Window B renames s3-1 without touching credentials: baseline keeps K2
    // and no keychain rewrite is forced.
    const renamedInB = {
      ...synced.merged,
      s3Connections: [{ ...synced.merged.s3Connections[0], name: "Analytics" }],
    };
    const afterRename = reconcileOutgoingDesktopSettingsPersist(
      synced.merged,
      renamedInB,
      synced.baselines,
    );
    assert.equal(afterRename.toPersist.s3Connections[0].name, "Analytics");
    assert.equal(afterRename.toPersist.s3Connections[0].accessKeyId, "AKIA_K2");
    assert.deepEqual(afterRename.forceRewriteSecretAccounts, []);

    // If Window B edits ONLY sessionToken (keeping K1 and S1 unchanged),
    // restoring K1 also forces rewriting S1 so keychain cannot keep S2 with K1.
    const tokenEditedInB = {
      ...renamedInB,
      s3Connections: [{ ...renamedInB.s3Connections[0], sessionToken: "TOKEN_T1" }],
    };
    const afterTokenEdit = reconcileOutgoingDesktopSettingsPersist(
      renamedInB,
      tokenEditedInB,
      afterRename.baselines,
    );
    assert.equal(afterTokenEdit.toPersist.s3Connections[0].accessKeyId, "AKIA_K1");
    const secretAcct = s3ConnectionSecretAccount("s3-1", "secretAccessKey");
    const tokenAcct = s3ConnectionSecretAccount("s3-1", "sessionToken");
    assert.ok(afterTokenEdit.forceRewriteSecretAccounts.includes(secretAcct));
    assert.ok(afterTokenEdit.forceRewriteSecretAccounts.includes(tokenAcct));

    // When Window A switches a profile from OpenAI to Anthropic and Window B
    // defers it, editing B's deferred OpenAI key keeps the Anthropic baseline
    // and must NOT force-delete the saved Anthropic secret account.
    const openaiLocal = {
      id: "prof-shared",
      name: "Shared",
      provider: "openai" as const,
      modelId: "gpt-4o",
      fieldValues: { OPENAI_API_KEY: "sk-openai-1" },
    };
    const anthropicRemote = {
      id: "prof-shared",
      name: "Shared",
      provider: "anthropic" as const,
      modelId: "claude-sonnet-4-6",
      fieldValues: { ANTHROPIC_API_KEY: "sk-ant-1" },
    };
    const currentAi = normalizeDesktopSettings({ aiProfiles: [openaiLocal] });
    const persistedRemote = splitDesktopSettingsSecrets(
      normalizeDesktopSettings({ aiProfiles: [anthropicRemote] }),
    ).publicSettings;
    const syncedAi = reconcileIncomingDesktopSettingsSync({
      current: currentAi,
      incoming: normalizeDesktopSettings(JSON.parse(JSON.stringify(persistedRemote))),
      storageLocation: "keychain",
      persistedUiProfileBaseline: null,
    });
    const editedOpenAi = {
      ...syncedAi.merged,
      aiProfiles: [
        {
          ...syncedAi.merged.aiProfiles[0],
          fieldValues: { OPENAI_API_KEY: "sk-openai-2" },
        },
      ],
    };
    const afterOpenAiEdit = reconcileOutgoingDesktopSettingsPersist(
      syncedAi.merged,
      editedOpenAi,
      syncedAi.baselines,
    );
    assert.equal(afterOpenAiEdit.toPersist.aiProfiles[0].provider, "anthropic");
    assert.equal(
      afterOpenAiEdit.forceRewriteSecretAccounts.includes(
        aiProfileSecretAccount("prof-shared", "ANTHROPIC_API_KEY"),
      ),
      false,
    );
  });

  it("drops stale cached keys when another window clears a custom profile key and updates configuredSecretKeys on full tuple overrides", () => {
    // Window A clears a custom profile's API key and replaces its endpoint URL.
    // Window B still caches the old key; storage sync must NOT pair the old key
    // with the replacement URL.
    const oldAuthCustom = {
      id: "prof-custom-1",
      name: "Endpoint",
      provider: "custom" as const,
      modelId: "m1",
      fieldValues: {
        OPENAI_COMPATIBLE_BASE_URL: "https://old.corp.example/v1",
        OPENAI_COMPATIBLE_MODEL: "m1",
        OPENAI_COMPATIBLE_API_KEY: "sk-old-secret",
      },
    };
    const currentB = normalizeDesktopSettings({ aiProfiles: [oldAuthCustom] });
    const replacementKeyless = {
      ...oldAuthCustom,
      fieldValues: {
        OPENAI_COMPATIBLE_BASE_URL: "https://public.other.example/v1",
        OPENAI_COMPATIBLE_MODEL: "m1",
      },
    };
    const persistedByA = splitDesktopSettingsSecrets(
      normalizeDesktopSettings({ aiProfiles: [replacementKeyless] }),
    ).publicSettings;
    const syncedClear = reconcileIncomingDesktopSettingsSync({
      current: currentB,
      incoming: normalizeDesktopSettings(JSON.parse(JSON.stringify(persistedByA))),
      storageLocation: "keychain",
      persistedUiProfileBaseline: null,
    });
    assert.equal(
      syncedClear.merged.aiProfiles[0].fieldValues.OPENAI_COMPATIBLE_BASE_URL,
      "https://public.other.example/v1",
    );
    assert.equal(syncedClear.merged.aiProfiles[0].fieldValues.OPENAI_COMPATIBLE_API_KEY, undefined);

    // If Window A adds a Bedrock AWS_SESSION_TOKEN (deferred in B) and B then
    // edits a required secret (forcing B's complete local tuple without token),
    // the persisted profile drops AWS_SESSION_TOKEN from configuredSecretKeys.
    const bedrockB = {
      id: "prof-bedrock",
      name: "Bedrock",
      provider: "bedrock" as const,
      modelId: "anthropic.claude-3-5-sonnet",
      fieldValues: {
        AWS_ACCESS_KEY_ID: "AKIA_1",
        AWS_SECRET_ACCESS_KEY: "SECRET_1",
      },
    };
    const bedrockAWithToken = {
      ...bedrockB,
      fieldValues: {
        ...bedrockB.fieldValues,
        AWS_SESSION_TOKEN: "TOK_REMOTE",
      },
    };
    const persistedBedrockA = splitDesktopSettingsSecrets(
      normalizeDesktopSettings({ aiProfiles: [bedrockAWithToken] }),
    ).publicSettings;
    const syncedBedrock = reconcileIncomingDesktopSettingsSync({
      current: normalizeDesktopSettings({ aiProfiles: [bedrockB] }),
      incoming: normalizeDesktopSettings(JSON.parse(JSON.stringify(persistedBedrockA))),
      storageLocation: "keychain",
      persistedUiProfileBaseline: null,
    });
    assert.ok(
      syncedBedrock.baselines.aiProfiles?.aiProfiles[0].configuredSecretKeys?.includes(
        "AWS_SESSION_TOKEN",
      ),
    );
    const editedBedrockB = {
      ...syncedBedrock.merged,
      aiProfiles: [
        {
          ...syncedBedrock.merged.aiProfiles[0],
          fieldValues: {
            AWS_ACCESS_KEY_ID: "AKIA_1",
            AWS_SECRET_ACCESS_KEY: "SECRET_2",
          },
        },
      ],
    };
    const persistedAfterLocalEdit = reconcileOutgoingDesktopSettingsPersist(
      syncedBedrock.merged,
      editedBedrockB,
      syncedBedrock.baselines,
    );
    assert.deepEqual(persistedAfterLocalEdit.toPersist.aiProfiles[0].configuredSecretKeys, [
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
    ]);

    // If Window A changes a custom profile from U1/K1 to U2/K2 (deferred in B)
    // and B then edits only the key to KB, persisting keeps U1 paired with KB
    // rather than pairing KB with deferred remote endpoint U2. A public-only
    // rename in B still preserves U2.
    const u1k1 = {
      id: "prof-custom-ep",
      name: "Corp LLM",
      provider: "custom" as const,
      modelId: "m1",
      fieldValues: {
        OPENAI_COMPATIBLE_BASE_URL: "https://u1.example/v1",
        OPENAI_COMPATIBLE_MODEL: "m1",
        OPENAI_COMPATIBLE_API_KEY: "sk-k1",
      },
    };
    const u2k2 = {
      ...u1k1,
      fieldValues: {
        OPENAI_COMPATIBLE_BASE_URL: "https://u2.example/v1",
        OPENAI_COMPATIBLE_MODEL: "m1",
        OPENAI_COMPATIBLE_API_KEY: "sk-k2",
      },
    };
    const persistedU2 = splitDesktopSettingsSecrets(
      normalizeDesktopSettings({ aiProfiles: [u2k2] }),
    ).publicSettings;
    const syncedCustomEp = reconcileIncomingDesktopSettingsSync({
      current: normalizeDesktopSettings({ aiProfiles: [u1k1] }),
      incoming: normalizeDesktopSettings(JSON.parse(JSON.stringify(persistedU2))),
      storageLocation: "keychain",
      persistedUiProfileBaseline: null,
    });
    assert.equal(
      syncedCustomEp.merged.aiProfiles[0].fieldValues.OPENAI_COMPATIBLE_BASE_URL,
      "https://u1.example/v1",
    );
    const renamedCustomEp = {
      ...syncedCustomEp.merged,
      aiProfiles: [{ ...syncedCustomEp.merged.aiProfiles[0], name: "Corp LLM Renamed" }],
    };
    const afterPublicRename = reconcileOutgoingDesktopSettingsPersist(
      syncedCustomEp.merged,
      renamedCustomEp,
      syncedCustomEp.baselines,
    );
    assert.equal(
      afterPublicRename.toPersist.aiProfiles[0].fieldValues.OPENAI_COMPATIBLE_BASE_URL,
      "https://u2.example/v1",
    );
    const keyEditedCustomEp = {
      ...renamedCustomEp,
      aiProfiles: [
        {
          ...renamedCustomEp.aiProfiles[0],
          fieldValues: {
            ...renamedCustomEp.aiProfiles[0].fieldValues,
            OPENAI_COMPATIBLE_API_KEY: "sk-kb",
          },
        },
      ],
    };
    const afterKeyEdit = reconcileOutgoingDesktopSettingsPersist(
      renamedCustomEp,
      keyEditedCustomEp,
      afterPublicRename.baselines,
    );
    assert.equal(
      afterKeyEdit.toPersist.aiProfiles[0].fieldValues.OPENAI_COMPATIBLE_BASE_URL,
      "https://u1.example/v1",
    );
    assert.deepEqual(afterKeyEdit.toPersist.aiProfiles[0].configuredSecretKeys, [
      "OPENAI_COMPATIBLE_API_KEY",
    ]);

    // An endpoint-only edit on an unhydrated custom profile (missed startup
    // hydration retaining configuredSecretKeys without a value) must NOT remove
    // the unresolved marker or force-delete the keychain secret.
    const unhydratedCustom = {
      id: "prof-unhydrated-custom",
      name: "Missed Hydration",
      provider: "custom" as const,
      modelId: "m1",
      fieldValues: {
        OPENAI_COMPATIBLE_BASE_URL: "https://u1.example/v1",
        OPENAI_COMPATIBLE_MODEL: "m1",
      },
      configuredSecretKeys: ["OPENAI_COMPATIBLE_API_KEY"],
    };
    const deferredOther = {
      id: "prof-deferred-other",
      name: "Deferred OpenAI",
      provider: "openai" as const,
      modelId: "gpt-4o",
      fieldValues: {},
      configuredSecretKeys: ["OPENAI_API_KEY"],
    };
    const prevUnhydrated = normalizeDesktopSettings({ aiProfiles: [unhydratedCustom] });
    const nextEndpointOnly = normalizeDesktopSettings({
      aiProfiles: [
        {
          ...unhydratedCustom,
          fieldValues: {
            ...unhydratedCustom.fieldValues,
            OPENAI_COMPATIBLE_BASE_URL: "https://u1-updated.example/v1",
          },
        },
      ],
    });
    const afterUnhydratedUrlEdit = reconcileOutgoingDesktopSettingsPersist(
      prevUnhydrated,
      nextEndpointOnly,
      {
        aiProfiles: {
          aiProfiles: [unhydratedCustom, deferredOther],
          defaultAiProfileId: unhydratedCustom.id,
        },
        s3Connections: null,
      },
    );
    assert.deepEqual(afterUnhydratedUrlEdit.toPersist.aiProfiles[0].configuredSecretKeys, [
      "OPENAI_COMPATIBLE_API_KEY",
    ]);
    assert.deepEqual(afterUnhydratedUrlEdit.forceRewriteSecretAccounts, []);

    // If startup hydration missed all three Bedrock secrets and the user clears
    // ONLY AWS_SESSION_TOKEN (removing its marker while leaving the required-key
    // markers intact), untouched unresolved required keys must stay in
    // configuredSecretKeys and must NOT be force-deleted from the keychain.
    const unhydratedBedrock = {
      id: "prof-unhydrated-bedrock",
      name: "Missed Bedrock",
      provider: "bedrock" as const,
      modelId: "anthropic.claude-3-5-sonnet",
      fieldValues: {},
      configuredSecretKeys: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"],
    };
    const clearedTokenOnly = {
      ...unhydratedBedrock,
      configuredSecretKeys: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
    };
    const afterClearTokenOnly = reconcileOutgoingDesktopSettingsPersist(
      normalizeDesktopSettings({ aiProfiles: [unhydratedBedrock] }),
      normalizeDesktopSettings({ aiProfiles: [clearedTokenOnly] }),
      {
        aiProfiles: {
          aiProfiles: [unhydratedBedrock, deferredOther],
          defaultAiProfileId: unhydratedBedrock.id,
        },
        s3Connections: null,
      },
    );
    assert.deepEqual(afterClearTokenOnly.toPersist.aiProfiles[0].configuredSecretKeys, [
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
    ]);
    assert.deepEqual(afterClearTokenOnly.forceRewriteSecretAccounts, [
      aiProfileSecretAccount("prof-unhydrated-bedrock", "AWS_SESSION_TOKEN"),
    ]);
  });

  it("keeps group-policy UI profile overrides intact during storage sync", () => {
    const defaults = normalizeDesktopSettings({});
    const policyUi = { ...defaults.uiProfile, enabled: true, locked: true };
    const current = { ...defaults, uiProfile: policyUi };
    const incoming = {
      ...defaults,
      language: "de",
      uiProfile: { ...defaults.uiProfile, onboarded: true },
    };

    const synced = reconcileIncomingDesktopSettingsSync({
      current,
      incoming,
      storageLocation: "keychain",
      persistedUiProfileBaseline: defaults.uiProfile,
    });

    assert.equal(synced.merged.language, "de");
    assert.deepEqual(synced.merged.uiProfile, policyUi);
    assert.equal(synced.nextPersistedUiProfileBaseline?.onboarded, true);
  });
});

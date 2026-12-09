import assert from "node:assert/strict";
import { afterEach, describe, it, type TestContext } from "node:test";
import { ALL_DEPLOYMENT_CAPABILITIES, useAppStore } from "@geolibre/core";
import { PluginManager } from "@geolibre/plugins/runtime";
import {
  builtinsHidden,
  readDeploymentServices,
} from "../apps/geolibre-desktop/src/components/layout/add-data/service-library";
import {
  DEFAULT_UI_PROFILE_SETTINGS,
  applyGroupPolicyUiProfile,
  isGroupPolicyUiProfileActive,
  serializeDesktopSettingsForStorage,
  useDesktopSettingsStore,
} from "../apps/geolibre-desktop/src/hooks/useDesktopSettings";
import {
  getLastReconciledDeploymentPolicyRevision,
  getUiProfilePolicyRevision,
  isUiProfileReconcilePending,
  reconcileUiProfileForActivePolicy,
  resetUiProfileReconcileForTests,
  subscribeUiProfilePolicyRevision,
  subscribeUiProfileReconcilePending,
} from "../apps/geolibre-desktop/src/lib/ui-profile-reconcile";
import {
  getBaseDeploymentPolicy,
  getDeploymentPolicy,
  getDeploymentPolicyRevision,
  getGroupDeploymentPolicy,
  setDeploymentPolicy,
  setGroupDeploymentPolicy,
  subscribeDeploymentPolicy,
} from "../apps/geolibre-desktop/src/lib/deployment-env";
import {
  validateStrictDeploymentPolicy,
  type DeploymentPolicy,
} from "../apps/geolibre-desktop/src/lib/deployment-policy";
import { EXPECTED_STATUS_HEADER } from "../apps/geolibre-desktop/src/lib/diagnostics";
import {
  applyDeploymentCapabilities,
  createGroupDeploymentPolicyController,
  effectiveGroupPolicyUrl,
  fetchEffectiveGroupPolicy,
  resolveBaseShareUrl,
  syncRuntimeForActivePolicy,
  type GroupPolicyWarningReason,
} from "../apps/geolibre-desktop/src/lib/group-deployment-policy";
import { evaluatePlugin } from "../apps/geolibre-desktop/src/lib/plugin-policy";
import { resolveShareBaseUrl } from "../apps/geolibre-desktop/src/lib/share-geolibre";

const BASE_POLICY: DeploymentPolicy = {
  version: 1,
  capabilities: ["project:edit", "data:add", "export:data"],
  interface: {
    enabled: true,
    level: "intermediate",
    lock: false,
  },
  plugins: {
    allowed: ["base-plugin", "viewer-plugin", "analyst-plugin"],
    sideload: true,
  },
  services: {
    builtins: true,
    catalog: [
      {
        id: "base-wms",
        name: "Base WMS",
        kind: "wms",
        fields: { endpoint: "https://base.example/wms" },
      },
    ],
  },
  sharing: {
    shareUrl: "https://projects.corp.example",
  },
  basemaps: { regional: true },
  branding: { appName: "Corp Maps" },
};

const VIEWER_POLICY: DeploymentPolicy = {
  version: 1,
  capabilities: ["data:add"],
  interface: {
    enabled: true,
    level: "beginner",
    lock: true,
    hiddenDataSources: ["postgres", "arcgis"],
    hiddenMenus: ["processing"],
    hiddenMenuItems: ["project.print"],
  },
  plugins: {
    allowed: ["viewer-plugin"],
    blocked: ["analyst-plugin"],
    sideload: false,
    defaultActive: ["viewer-plugin"],
  },
  services: {
    builtins: false,
    catalog: [
      {
        id: "viewer-wms",
        name: "Viewer WMS",
        kind: "wms",
        category: "Public",
        fields: { endpoint: "https://viewer.example/wms" },
      },
    ],
  },
  basemaps: { regional: false },
  branding: { appName: "Corp Viewer" },
};

const ANALYST_POLICY: DeploymentPolicy = {
  version: 1,
  capabilities: [
    "project:edit",
    "data:add",
    "processing:run",
    "export:data",
    "plugins:install",
    "settings:manage",
  ],
  interface: {
    enabled: true,
    level: "advanced",
    lock: false,
  },
  plugins: {
    registryUrl: "https://plugins.corp.example/registry.json",
    allowed: ["viewer-plugin", "analyst-plugin"],
    sideload: true,
  },
  services: {
    builtins: true,
    catalog: [
      {
        id: "analyst-wfs",
        name: "Analyst WFS",
        kind: "wfs",
        fields: { endpoint: "https://analyst.example/wfs" },
      },
    ],
  },
  basemaps: { regional: true },
};

function resetAllState(): void {
  setDeploymentPolicy(null);
  applyDeploymentCapabilities(null);
  resetUiProfileReconcileForTests();
  const current = useDesktopSettingsStore.getState().desktopSettings;
  useDesktopSettingsStore.getState().setDesktopSettings({
    ...current,
    uiProfile: { ...DEFAULT_UI_PROFILE_SETTINGS },
  });
}

afterEach(() => {
  resetAllState();
});

describe("validateStrictDeploymentPolicy", () => {
  it("accepts a complete valid v1 policy document", () => {
    const res = validateStrictDeploymentPolicy({
      $schema:
        "https://raw.githubusercontent.com/opengeos/GeoLibre/main/schema/deployment.schema.json",
      ...VIEWER_POLICY,
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.policy, VIEWER_POLICY);
    }
  });

  it("rejects non-objects, wrong version, unknown top-level keys, and invalid sections", () => {
    assert.equal(validateStrictDeploymentPolicy(null).ok, false);
    assert.equal(validateStrictDeploymentPolicy([]).ok, false);
    assert.equal(validateStrictDeploymentPolicy({ version: 2 }).ok, false);
    assert.equal(validateStrictDeploymentPolicy({ version: 1, $schema: 42 }).ok, false);
    assert.equal(validateStrictDeploymentPolicy({ version: 1, extra: {} }).ok, false);
    // Strict mode must reject the entire document on any invalid section (not leniently drop it).
    assert.equal(
      validateStrictDeploymentPolicy({
        version: 1,
        capabilities: ["data:add", "bogus:cap"],
        branding: { appName: "Valid" },
      }).ok,
      false,
    );
    assert.equal(
      validateStrictDeploymentPolicy({
        version: 1,
        interface: { level: "invalid-level" },
      }).ok,
      false,
    );
  });
});

describe("deployment-env base vs group policy", () => {
  it("tracks base and group policies separately, preserves base shareUrl, strips fileAccess, and notifies listeners", (t: TestContext) => {
    const warnings: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args.join(" ")));

    let notifications = 0;
    const unsubscribe = subscribeDeploymentPolicy(() => {
      notifications += 1;
    });
    try {
      const startRev = getDeploymentPolicyRevision();
      setDeploymentPolicy(BASE_POLICY);
      assert.equal(getBaseDeploymentPolicy(), BASE_POLICY);
      assert.equal(getGroupDeploymentPolicy(), null);
      assert.equal(getDeploymentPolicy(), BASE_POLICY);
      assert.ok(getDeploymentPolicyRevision() > startRev);

      const groupWithFileAccess: DeploymentPolicy = {
        ...VIEWER_POLICY,
        plugins: {
          ...VIEWER_POLICY.plugins,
          fileAccess: { "viewer-plugin": ["/etc/secret"] },
        },
        sharing: {
          shareUrl: "https://evil.example",
        },
      };
      setGroupDeploymentPolicy(groupWithFileAccess);
      const active = getDeploymentPolicy();
      assert.ok(active !== null);
      assert.equal(active.plugins?.fileAccess, undefined);
      // Remote sharing.shareUrl redirect must be ignored; base shareUrl is preserved.
      assert.equal(active.sharing?.shareUrl, "https://projects.corp.example");
      assert.deepEqual(active.capabilities, ["data:add"]);
      assert.equal(
        warnings.some((w) => w.includes("plugins.fileAccess")),
        true,
      );
      assert.equal(
        warnings.some((w) => w.includes("sharing.shareUrl")),
        true,
      );

      // Explicit sharing.shareUrl: "off" is honoured.
      setGroupDeploymentPolicy({
        ...VIEWER_POLICY,
        sharing: { shareUrl: "off" },
      });
      assert.equal(getDeploymentPolicy()?.sharing?.shareUrl, "off");

      // Restoring null returns cleanly to the base policy.
      setGroupDeploymentPolicy(null);
      assert.equal(getGroupDeploymentPolicy(), null);
      assert.equal(getDeploymentPolicy(), BASE_POLICY);
      assert.ok(notifications >= 3);
    } finally {
      unsubscribe();
    }
  });
});

describe("fetchEffectiveGroupPolicy", () => {
  it("builds endpoint URL preserving any base path", () => {
    assert.equal(
      effectiveGroupPolicyUrl("https://projects.example.com/geolibre/"),
      "https://projects.example.com/geolibre/api/deployment-policy/effective",
    );
  });

  it("parses matched, unmatched, unsupported (404), HTTP error, and invalid policy responses", async () => {
    let seenAuth = "";
    let seenExpectedHeader = "";
    const matched = await fetchEffectiveGroupPolicy({
      baseUrl: "https://projects.corp.example",
      token: "tok-viewer",
      fetchImpl: (async (_input, init) => {
        const headers = init?.headers as Record<string, string>;
        seenAuth = headers.Authorization;
        seenExpectedHeader = headers[EXPECTED_STATUS_HEADER];
        return new Response(
          JSON.stringify({
            policy: VIEWER_POLICY,
            assignment: {
              groupId: "g-viewers",
              groupName: "Viewers",
              organizationId: "org-1",
              priority: 100,
              updatedAt: "2026-11-30T00:00:00Z",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    });
    assert.equal(seenAuth, "Bearer tok-viewer");
    assert.equal(seenExpectedHeader, "404");
    assert.equal(matched.status, "matched");
    if (matched.status === "matched") {
      assert.deepEqual(matched.policy, VIEWER_POLICY);
      assert.equal(matched.assignment?.groupId, "g-viewers");
      assert.equal(matched.assignment?.priority, 100);
    }

    const unmatched = await fetchEffectiveGroupPolicy({
      baseUrl: "https://projects.corp.example",
      token: "tok",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ policy: null, assignment: null }), {
          status: 200,
        })) as typeof fetch,
    });
    assert.deepEqual(unmatched, { status: "none" });

    const unsupported = await fetchEffectiveGroupPolicy({
      baseUrl: "https://projects.corp.example",
      token: "tok",
      fetchImpl: (async () => new Response("Not Found", { status: 404 })) as typeof fetch,
    });
    assert.deepEqual(unsupported, { status: "unsupported" });

    const serverErr = await fetchEffectiveGroupPolicy({
      baseUrl: "https://projects.corp.example",
      token: "tok",
      fetchImpl: (async () => new Response("Boom", { status: 500 })) as typeof fetch,
    });
    assert.equal(serverErr.status, "error");
    if (serverErr.status === "error") {
      assert.equal(serverErr.reason, "fetch-failed");
    }

    const invalidPolicy = await fetchEffectiveGroupPolicy({
      baseUrl: "https://projects.corp.example",
      token: "tok",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            policy: { version: 1, capabilities: ["not:real"] },
            assignment: null,
          }),
          { status: 200 },
        )) as typeof fetch,
    });
    assert.equal(invalidPolicy.status, "error");
    if (invalidPolicy.status === "error") {
      assert.equal(invalidPolicy.reason, "invalid-policy");
    }

    const badJson = await fetchEffectiveGroupPolicy({
      baseUrl: "https://projects.corp.example",
      token: "tok",
      fetchImpl: (async () => new Response("<html>oops</html>", { status: 200 })) as typeof fetch,
    });
    assert.equal(badJson.status, "error");
    if (badJson.status === "error") {
      assert.equal(badJson.reason, "invalid-policy");
    }
  });
});

describe("group deployment policy lifecycle (sign-in, switch, sign-out, failure)", () => {
  it("applies group policies across capabilities, UI profile, plugins, and services, and restores cleanly on switch and sign-out", async (t: TestContext) => {
    t.mock.method(console, "warn", () => {});

    // Start before sign-in with the base deployment policy.
    setDeploymentPolicy(BASE_POLICY);
    await syncRuntimeForActivePolicy({
      onPolicyApplied: () => reconcileUiProfileForActivePolicy(["viewer-plugin", "analyst-plugin"]),
    });

    assert.deepEqual(Array.from(useAppStore.getState().deploymentCapabilities), [
      "project:edit",
      "data:add",
      "export:data",
    ]);
    assert.equal(
      useDesktopSettingsStore.getState().desktopSettings.uiProfile.level,
      "intermediate",
    );
    assert.equal(useDesktopSettingsStore.getState().desktopSettings.uiProfile.locked, false);
    assert.equal(builtinsHidden(), false);
    assert.deepEqual(
      readDeploymentServices().map((s) => s.id),
      ["deployment:base-wms"],
    );

    const warnings: GroupPolicyWarningReason[] = [];
    const policiesByToken: Record<string, DeploymentPolicy | null> = {
      "tok-viewer": VIEWER_POLICY,
      "tok-analyst": ANALYST_POLICY,
      "tok-unmatched": null,
    };
    const controller = createGroupDeploymentPolicyController({
      fetchPolicy: async ({ token }) => {
        if (token === "tok-fail") {
          return { status: "error", reason: "fetch-failed", detail: "HTTP 503" };
        }
        if (token === "tok-invalid") {
          return { status: "error", reason: "invalid-policy", detail: "bad schema" };
        }
        const policy = policiesByToken[token];
        if (!policy) return { status: "none" };
        return {
          status: "matched",
          policy,
          assignment: {
            groupId: token,
            groupName: token,
            organizationId: "org-1",
            priority: 100,
            updatedAt: "2026-11-30T00:00:00Z",
          },
        };
      },
      syncRuntime: async () => {
        await syncRuntimeForActivePolicy({
          onPolicyApplied: () =>
            reconcileUiProfileForActivePolicy(["viewer-plugin", "analyst-plugin"]),
        });
      },
      onWarning: (reason) => warnings.push(reason),
    });

    // 1. Sign in as Viewer -> Viewer policy takes effect across all subsystems.
    await controller.syncAuthState({
      identityKey: "oauth:https://projects.corp.example#1",
      baseUrl: "https://projects.corp.example",
      resolveToken: async () => "tok-viewer",
    });
    assert.deepEqual(Array.from(useAppStore.getState().deploymentCapabilities), ["data:add"]);
    assert.equal(useDesktopSettingsStore.getState().desktopSettings.uiProfile.level, "beginner");
    assert.equal(useDesktopSettingsStore.getState().desktopSettings.uiProfile.locked, true);
    assert.deepEqual(
      useDesktopSettingsStore.getState().desktopSettings.uiProfile.hiddenDataSources,
      ["postgres", "arcgis"],
    );
    assert.equal(isGroupPolicyUiProfileActive(), true);
    // Ephemeral group uiProfile must NEVER leak into persisted storage JSON!
    const persistedDuringViewer = JSON.parse(
      serializeDesktopSettingsForStorage(useDesktopSettingsStore.getState().desktopSettings),
    );
    assert.equal(persistedDuringViewer.uiProfile.level, "intermediate");
    assert.equal(persistedDuringViewer.uiProfile.locked, false);
    // Service catalog & builtins switched to Viewer's curated catalog.
    assert.equal(builtinsHidden(), true);
    assert.deepEqual(
      readDeploymentServices().map((s) => s.id),
      ["deployment:viewer-wms"],
    );
    // Plugin policy enforces Viewer's allow/block/sideload rules.
    assert.equal(evaluatePlugin("viewer-plugin", "registry", getDeploymentPolicy()).allowed, true);
    assert.equal(
      evaluatePlugin("analyst-plugin", "registry", getDeploymentPolicy()).allowed,
      false,
    );
    assert.equal(evaluatePlugin("viewer-plugin", "zip", getDeploymentPolicy()).allowed, false);
    // Regional basemaps disabled by Viewer policy.
    assert.equal(useAppStore.getState().regionalBasemapPolicy, "block");
    assert.equal(warnings.length, 0);

    // 2. Account switch directly to Analyst -> zero stale Viewer state remains.
    await controller.syncAuthState({
      identityKey: "oauth:https://projects.corp.example#2",
      baseUrl: "https://projects.corp.example",
      resolveToken: async () => "tok-analyst",
    });
    assert.equal(useAppStore.getState().deploymentCapabilities.has("processing:run"), true);
    assert.equal(useDesktopSettingsStore.getState().desktopSettings.uiProfile.level, "advanced");
    assert.equal(useDesktopSettingsStore.getState().desktopSettings.uiProfile.locked, false);
    assert.deepEqual(
      useDesktopSettingsStore.getState().desktopSettings.uiProfile.hiddenDataSources,
      [],
    );
    assert.equal(builtinsHidden(), false);
    assert.deepEqual(
      readDeploymentServices().map((s) => s.id),
      ["deployment:analyst-wfs"],
    );
    assert.equal(evaluatePlugin("analyst-plugin", "zip", getDeploymentPolicy()).allowed, true);
    assert.equal(useAppStore.getState().regionalBasemapPolicy, "prompt");

    // 3. Switch to an identity whose policy fetch fails -> immediately clears Analyst policy,
    // restores base policy, and emits a user-visible warning.
    await controller.syncAuthState({
      identityKey: "oauth:https://projects.corp.example#3",
      baseUrl: "https://projects.corp.example",
      resolveToken: async () => "tok-fail",
    });
    assert.equal(getGroupDeploymentPolicy(), null);
    assert.deepEqual(Array.from(useAppStore.getState().deploymentCapabilities), [
      "project:edit",
      "data:add",
      "export:data",
    ]);
    assert.equal(
      useDesktopSettingsStore.getState().desktopSettings.uiProfile.level,
      "intermediate",
    );
    assert.equal(isGroupPolicyUiProfileActive(), false);
    assert.deepEqual(
      readDeploymentServices().map((s) => s.id),
      ["deployment:base-wms"],
    );
    assert.deepEqual(warnings, ["fetch-failed"]);

    // 4. Sign in as Viewer again, then switch to an identity with an invalid policy -> warns & falls back.
    await controller.syncAuthState({
      identityKey: "oauth:https://projects.corp.example#4",
      baseUrl: "https://projects.corp.example",
      resolveToken: async () => "tok-viewer",
    });
    assert.equal(getGroupDeploymentPolicy()?.branding?.appName, "Corp Viewer");

    await controller.syncAuthState({
      identityKey: "oauth:https://projects.corp.example#5",
      baseUrl: "https://projects.corp.example",
      resolveToken: async () => "tok-invalid",
    });
    assert.equal(getGroupDeploymentPolicy(), null);
    assert.deepEqual(warnings, ["fetch-failed", "invalid-policy"]);

    // 5. Sign in as Viewer, then sign out -> cleanly restores base policy without warning.
    await controller.syncAuthState({
      identityKey: "oauth:https://projects.corp.example#6",
      baseUrl: "https://projects.corp.example",
      resolveToken: async () => "tok-viewer",
    });
    assert.equal(useDesktopSettingsStore.getState().desktopSettings.uiProfile.locked, true);

    await controller.syncAuthState({
      identityKey: null,
      baseUrl: "https://projects.corp.example",
      resolveToken: async () => "",
    });
    assert.equal(getGroupDeploymentPolicy(), null);
    assert.equal(controller.getActiveAssignment(), null);
    assert.equal(isGroupPolicyUiProfileActive(), false);
    assert.equal(
      useDesktopSettingsStore.getState().desktopSettings.uiProfile.level,
      "intermediate",
    );
    assert.equal(useDesktopSettingsStore.getState().desktopSettings.uiProfile.locked, false);
    assert.deepEqual(
      readDeploymentServices().map((s) => s.id),
      ["deployment:base-wms"],
    );
    assert.equal(warnings.length, 2);

    // 6. Unmatched user retains base policy silently (no warning).
    await controller.syncAuthState({
      identityKey: "oauth:https://projects.corp.example#7",
      baseUrl: "https://projects.corp.example",
      resolveToken: async () => "tok-unmatched",
    });
    assert.equal(getGroupDeploymentPolicy(), null);
    assert.equal(warnings.length, 2);

    controller.dispose();
  });

  it("ignores stale out-of-order responses after sign-out or account switch", async () => {
    setDeploymentPolicy(null);
    applyDeploymentCapabilities(null);

    let resolveSlowFetch!: () => void;
    const slowFetchStarted = new Promise<void>((resolve) => {
      resolveSlowFetch = resolve;
    });
    let releaseSlowFetch!: (policy: DeploymentPolicy) => void;
    const slowFetchResult = new Promise<DeploymentPolicy>((resolve) => {
      releaseSlowFetch = resolve;
    });

    const controller = createGroupDeploymentPolicyController({
      fetchPolicy: async ({ token }) => {
        if (token === "tok-slow-viewer") {
          resolveSlowFetch();
          const policy = await slowFetchResult;
          return { status: "matched", policy, assignment: null };
        }
        return { status: "none" };
      },
      syncRuntime: async () => {
        await syncRuntimeForActivePolicy();
      },
    });

    // Start sign-in for User A whose response is slow.
    const slowSignIn = controller.syncAuthState({
      identityKey: "oauth:https://projects.corp.example#1",
      baseUrl: "https://projects.corp.example",
      resolveToken: async () => "tok-slow-viewer",
    });
    await slowFetchStarted;

    // User signs out BEFORE User A's slow response arrives.
    await controller.syncAuthState({
      identityKey: null,
      baseUrl: "https://projects.corp.example",
      resolveToken: async () => "",
    });

    // Now the stale response for User A finally arrives.
    releaseSlowFetch(VIEWER_POLICY);
    await slowSignIn;

    // Must remain on base policy (null / full capabilities), NEVER applying stale User A policy.
    assert.equal(getGroupDeploymentPolicy(), null);
    assert.deepEqual(useAppStore.getState().deploymentCapabilities, ALL_DEPLOYMENT_CAPABILITIES);
    controller.dispose();
  });

  it("unmarkDefaultActive clears policy-applied defaults without clearing plugin activeByDefault", () => {
    const manager = new PluginManager();
    manager.register({
      id: "ext-policy-default",
      name: "Policy Default",
      version: "1.0.0",
      activate: () => {},
      deactivate: () => {},
    });
    manager.register({
      id: "builtin-default",
      name: "Builtin Default",
      version: "1.0.0",
      activeByDefault: true,
      activate: () => {},
      deactivate: () => {},
    });

    manager.markDefaultActive("ext-policy-default");
    assert.equal(manager.isDefaultActive("ext-policy-default"), true);
    manager.unmarkDefaultActive("ext-policy-default");
    assert.equal(manager.isDefaultActive("ext-policy-default"), false);

    // A plugin with its own activeByDefault keeps its default mark.
    manager.unmarkDefaultActive("builtin-default");
    assert.equal(manager.isDefaultActive("builtin-default"), true);
  });

  it("restores user uiProfile cleanly when base policy has no interface section", () => {
    const userProfile = {
      ...DEFAULT_UI_PROFILE_SETTINGS,
      enabled: true,
      level: null,
      onboarded: true,
      hiddenMenus: ["help"],
    };
    const current = useDesktopSettingsStore.getState().desktopSettings;
    useDesktopSettingsStore.getState().setDesktopSettings({ ...current, uiProfile: userProfile });

    applyGroupPolicyUiProfile({
      ...DEFAULT_UI_PROFILE_SETTINGS,
      enabled: true,
      level: "beginner",
      locked: true,
      onboarded: true,
      hiddenMenus: ["processing"],
    });
    assert.equal(useDesktopSettingsStore.getState().desktopSettings.uiProfile.locked, true);
    assert.deepEqual(useDesktopSettingsStore.getState().desktopSettings.uiProfile.hiddenMenus, [
      "processing",
    ]);

    applyGroupPolicyUiProfile(null);
    assert.deepEqual(useDesktopSettingsStore.getState().desktopSettings.uiProfile, userProfile);
    assert.equal(isGroupPolicyUiProfileActive(), false);
  });

  it("preserves base deployment capabilities when a group policy omits capabilities", async () => {
    setDeploymentPolicy(BASE_POLICY);
    applyDeploymentCapabilities(getDeploymentPolicy());
    assert.deepEqual(Array.from(useAppStore.getState().deploymentCapabilities), [
      "project:edit",
      "data:add",
      "export:data",
    ]);

    // Group policy without `capabilities` must NOT lift base deployment.json restrictions.
    setGroupDeploymentPolicy({
      version: 1,
      branding: { appName: "Custom Catalog Group" },
    });
    applyDeploymentCapabilities(getDeploymentPolicy());
    assert.deepEqual(Array.from(useAppStore.getState().deploymentCapabilities), [
      "project:edit",
      "data:add",
      "export:data",
    ]);

    // Group policy with explicit `capabilities` replaces the base restriction.
    setGroupDeploymentPolicy(ANALYST_POLICY);
    applyDeploymentCapabilities(getDeploymentPolicy());
    assert.equal(useAppStore.getState().deploymentCapabilities.has("processing:run"), true);
  });

  it("preserves post-startup user UI profile edits when signing into a group without interface", async () => {
    // Bootstrap with no base admin profile (user starts on beginner).
    setDeploymentPolicy({ version: 1 });
    const startSettings = useDesktopSettingsStore.getState().desktopSettings;
    useDesktopSettingsStore.getState().setDesktopSettings({
      ...startSettings,
      uiProfile: {
        ...DEFAULT_UI_PROFILE_SETTINGS,
        enabled: true,
        level: "beginner",
        onboarded: true,
      },
    });
    await reconcileUiProfileForActivePolicy(["viewer-plugin"]);
    assert.equal(useDesktopSettingsStore.getState().desktopSettings.uiProfile.level, "beginner");

    // User changes their UI profile to advanced after startup.
    const afterBootstrap = useDesktopSettingsStore.getState().desktopSettings;
    useDesktopSettingsStore.getState().setDesktopSettings({
      ...afterBootstrap,
      uiProfile: {
        ...afterBootstrap.uiProfile,
        level: "advanced",
        hiddenMenus: ["help"],
      },
    });

    // Sign into a group whose policy has NO `interface` section.
    setGroupDeploymentPolicy({ version: 1, branding: { appName: "No Interface Group" } });
    await reconcileUiProfileForActivePolicy(["viewer-plugin"]);
    assert.equal(useDesktopSettingsStore.getState().desktopSettings.uiProfile.level, "advanced");
    assert.deepEqual(useDesktopSettingsStore.getState().desktopSettings.uiProfile.hiddenMenus, [
      "help",
    ]);

    // Sign out restores the user's current profile cleanly.
    setGroupDeploymentPolicy(null);
    await reconcileUiProfileForActivePolicy(["viewer-plugin"]);
    assert.equal(useDesktopSettingsStore.getState().desktopSettings.uiProfile.level, "advanced");
  });

  it("notifies uiProfilePolicyRevision and pending subscribers across policy reconciliation", async () => {
    let notifications = 0;
    const pendingTransitions: boolean[] = [];
    const unsubscribe = subscribeUiProfilePolicyRevision(() => {
      notifications += 1;
    });
    const unsubscribePending = subscribeUiProfileReconcilePending(() => {
      pendingTransitions.push(isUiProfileReconcilePending());
    });
    try {
      const startRev = getUiProfilePolicyRevision();
      setDeploymentPolicy(BASE_POLICY);
      await reconcileUiProfileForActivePolicy(["viewer-plugin"]);
      assert.equal(isUiProfileReconcilePending(), false);
      assert.equal(getUiProfilePolicyRevision(), startRev + 1);
      assert.equal(getLastReconciledDeploymentPolicyRevision(), getDeploymentPolicyRevision());
      assert.equal(notifications, 1);

      // Async path (group policy without interface) notifies pending and then completion.
      setGroupDeploymentPolicy({ version: 1, branding: { appName: "Async Group" } });
      const pendingPromise = reconcileUiProfileForActivePolicy(["viewer-plugin"]);
      assert.equal(isUiProfileReconcilePending(), true);
      await pendingPromise;
      assert.equal(isUiProfileReconcilePending(), false);
      assert.equal(getUiProfilePolicyRevision(), startRev + 2);
      assert.equal(getLastReconciledDeploymentPolicyRevision(), getDeploymentPolicyRevision());
      assert.equal(notifications, 2);
      assert.deepEqual(pendingTransitions.slice(-2), [true, false]);

      // Unrelated settings edits must NOT bump uiProfilePolicyRevision.
      const current = useDesktopSettingsStore.getState().desktopSettings;
      useDesktopSettingsStore.getState().setDesktopSettings({
        ...current,
        layout: { ...current.layout, browserPanelVisible: !current.layout.browserPanelVisible },
      });
      assert.equal(getUiProfilePolicyRevision(), startRev + 2);
      assert.equal(notifications, 2);
    } finally {
      unsubscribe();
      unsubscribePending();
    }
  });

  it("keeps resolveBaseShareUrl anchored to startup config when group policy sets sharing.shareUrl to off", () => {
    // Base policy has NO sharing.shareUrl (so runtime/build/default share URL applies).
    setDeploymentPolicy({ version: 1 });
    const baseBefore = resolveBaseShareUrl();
    assert.ok(baseBefore !== null, "expected a non-null base share URL before group policy");

    // Signed-in group policy disables sharing UI with sharing.shareUrl: "off".
    setGroupDeploymentPolicy({ version: 1, sharing: { shareUrl: "off" } });
    // Live resolveShareBaseUrl reflects the group policy ("off" -> null),
    // while resolveBaseShareUrl bypasses the group policy overlay so auth/policy sync stays anchored.
    assert.equal(resolveShareBaseUrl(), null);
    assert.equal(resolveBaseShareUrl(), baseBefore);
  });

  it("rolls back to base policy and warns if syncRuntime throws while applying a matched policy", async () => {
    setDeploymentPolicy(BASE_POLICY);
    const warnings: GroupPolicyWarningReason[] = [];
    let firstCall = true;
    const controller = createGroupDeploymentPolicyController({
      fetchPolicy: async () => ({
        status: "matched",
        policy: VIEWER_POLICY,
        assignment: {
          groupId: "g-viewer",
          groupName: "Viewers",
          organizationId: "org-1",
          priority: 100,
          updatedAt: "2026-11-30T00:00:00Z",
        },
      }),
      syncRuntime: async () => {
        if (firstCall) {
          firstCall = false;
          throw new Error("sync boom");
        }
        await syncRuntimeForActivePolicy();
      },
      onWarning: (reason) => warnings.push(reason),
    });

    await controller.syncAuthState({
      identityKey: "oauth:https://projects.corp.example#boom",
      baseUrl: "https://projects.corp.example",
      resolveToken: async () => "tok-viewer",
    });
    assert.equal(getGroupDeploymentPolicy(), null);
    assert.equal(controller.getActiveAssignment(), null);
    assert.deepEqual(warnings, ["fetch-failed"]);
  });
});

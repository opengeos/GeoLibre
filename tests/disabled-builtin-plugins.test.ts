import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ProjectPluginState } from "@geolibre/core";
import {
  PluginOperationSupersededError,
  type LazyPluginRegistration,
} from "../packages/plugins/src/builtin-plugin-lifecycle";
import { PluginManager } from "../packages/plugins/src/plugin-manager";
import type { GeoLibreAppAPI, GeoLibrePlugin } from "../packages/plugins/src/types";
import {
  getDisabledBuiltInPluginIds,
  isBuiltInPluginDisabled,
} from "../apps/geolibre-desktop/src/lib/plugin-policy";
import {
  parseDeploymentPolicy,
  resolveDeploymentPolicy,
  validateStrictDeploymentPolicy,
} from "../apps/geolibre-desktop/src/lib/deployment-policy";

function makeStubApp(renderer: "maplibre" | "cesium" | "mapbox" | "arcgis" = "maplibre"): {
  app: GeoLibreAppAPI;
  layerControlVisibility: boolean[];
} {
  const layerControlVisibility: boolean[] = [];
  const app = {
    getMapRenderer: () => renderer,
    getHostPluginApiVersion: () => 1,
    setBuiltInMapControlVisible: (control: string, visible: boolean) => {
      if (control === "layer-control") layerControlVisibility.push(visible);
    },
    setBuiltInMapControlPosition: () => true,
  } as unknown as GeoLibreAppAPI;
  return { app, layerControlVisibility };
}

function makeLazyBuiltIn(
  id: string,
  options: { activeByDefault?: boolean; urlParameterNames?: string[] } = {},
) {
  let loadCalls = 0;
  let activateCalls = 0;
  let deactivateCalls = 0;
  let applyStateCalls = 0;
  let urlCalls = 0;
  let storedState: unknown = undefined;
  let position: "top-right" | "top-left" = "top-right";

  const implementation: GeoLibrePlugin = {
    id,
    name: `Plugin ${id}`,
    version: "1.0.0",
    activeByDefault: options.activeByDefault,
    urlParameterNames: options.urlParameterNames,
    activate: () => {
      activateCalls += 1;
      return true;
    },
    deactivate: () => {
      deactivateCalls += 1;
    },
    getProjectState: () => storedState,
    applyProjectState: (_app, state) => {
      applyStateCalls += 1;
      storedState = state;
      return true;
    },
    getMapControlPosition: () => position,
    setMapControlPosition: (_app, next) => {
      position = next === "top-left" ? "top-left" : "top-right";
      return true;
    },
    handleUrlParameters: options.urlParameterNames
      ? () => {
          urlCalls += 1;
        }
      : undefined,
  };

  let loaded = false;
  const registration: LazyPluginRegistration = {
    metadata: {
      id,
      name: `Plugin ${id}`,
      version: "1.0.0",
      category: "map",
      activeByDefault: options.activeByDefault,
      engines: ["maplibre", "mapbox", "arcgis", "cesium"] as const,
      hooks: [
        "getProjectState",
        "applyProjectState",
        "getMapControlPosition",
        "setMapControlPosition",
        ...(options.urlParameterNames ? (["handleUrlParameters"] as const) : []),
      ],
      defaultMapControlPosition: "top-right" as const,
      urlParameterNames: options.urlParameterNames,
    },
    peek: () => (loaded ? implementation : undefined),
    load: async () => {
      loadCalls += 1;
      loaded = true;
      return implementation;
    },
  };

  return {
    registration,
    implementation,
    stats: () => ({ loadCalls, activateCalls, deactivateCalls, applyStateCalls, urlCalls }),
  };
}

describe("plugins.disabledBuiltins policy helpers", () => {
  test("parses, trims, and strictly validates disabledBuiltins", () => {
    const parsed = parseDeploymentPolicy(
      JSON.stringify({
        version: 1,
        plugins: {
          disabledBuiltins: [" maplibre-atmosphere-effects ", "maplibre-deckgl-viz"],
        },
      }),
    );
    assert.deepEqual(parsed?.plugins?.disabledBuiltins, [
      "maplibre-atmosphere-effects",
      "maplibre-deckgl-viz",
    ]);

    const strictOk = validateStrictDeploymentPolicy({
      version: 1,
      plugins: { disabledBuiltins: ["maplibre-atmosphere-effects"] },
    });
    assert.equal(strictOk.ok, true);
    if (strictOk.ok) {
      assert.deepEqual(strictOk.policy.plugins?.disabledBuiltins, ["maplibre-atmosphere-effects"]);
    }

    const strictBad = validateStrictDeploymentPolicy({
      version: 1,
      plugins: { disabledBuiltins: ["maplibre-atmosphere-effects", ""] },
    });
    assert.equal(strictBad.ok, false);
  });

  test("filters non-built-in ids, trims, and deduplicates", () => {
    const policy = resolveDeploymentPolicy({
      version: 1,
      plugins: {
        disabledBuiltins: [
          " maplibre-atmosphere-effects ",
          "external-community-plugin",
          "maplibre-deckgl-viz",
        ],
      },
    });
    const builtIns = new Set(["maplibre-atmosphere-effects", "maplibre-deckgl-viz"]);
    assert.deepEqual(getDisabledBuiltInPluginIds(policy, builtIns), [
      "maplibre-atmosphere-effects",
      "maplibre-deckgl-viz",
    ]);
    assert.equal(isBuiltInPluginDisabled("maplibre-atmosphere-effects", policy), true);
    assert.equal(isBuiltInPluginDisabled("maplibre-layer-control", policy), false);
    assert.equal(isBuiltInPluginDisabled("maplibre-atmosphere-effects", null), false);
  });

  test("omitted disabledBuiltins differs from empty list and ignores hiddenPlugins", () => {
    const omitted = resolveDeploymentPolicy({
      version: 1,
      interface: { hiddenPlugins: ["maplibre-atmosphere-effects"] },
      plugins: {},
    });
    assert.equal(omitted?.plugins?.disabledBuiltins, undefined);
    assert.deepEqual(getDisabledBuiltInPluginIds(omitted), []);
    assert.equal(isBuiltInPluginDisabled("maplibre-atmosphere-effects", omitted), false);

    const empty = resolveDeploymentPolicy({
      version: 1,
      plugins: { disabledBuiltins: [] },
    });
    assert.deepEqual(empty?.plugins?.disabledBuiltins, []);
    assert.deepEqual(getDisabledBuiltInPluginIds(empty), []);
  });
});

describe("PluginManager disabledBuiltins lifecycle", () => {
  test("activeByDefault lazy built-ins stay unloaded and inactive on fresh project restore", async () => {
    const manager = new PluginManager();
    const effects = makeLazyBuiltIn("maplibre-atmosphere-effects", { activeByDefault: true });
    const deck = makeLazyBuiltIn("maplibre-deckgl-viz", { activeByDefault: true });
    manager.registerLazy(effects.registration);
    manager.registerLazy(deck.registration);

    manager.setDisabledPlugins(["maplibre-atmosphere-effects"]);
    assert.equal(manager.isDisabled("maplibre-atmosphere-effects"), true);
    assert.equal(manager.isDefaultActive("maplibre-atmosphere-effects"), false);
    assert.equal(manager.isDefaultActive("maplibre-deckgl-viz"), true);

    const { app } = makeStubApp();
    manager.restoreProjectState(null, app);
    await manager.pendingActivation("maplibre-deckgl-viz");

    assert.equal(manager.isActive("maplibre-atmosphere-effects"), false);
    assert.equal(manager.isActive("maplibre-deckgl-viz"), true);
    assert.equal(effects.stats().loadCalls, 0);
    assert.equal(effects.stats().activateCalls, 0);
    assert.equal(deck.stats().loadCalls, 1);
    assert.equal(deck.stats().activateCalls, 1);

    // Fresh project snapshot does not claim the disabled plugin was active.
    const snapshot = manager.getProjectState();
    assert.ok(!snapshot.activePluginIds.includes("maplibre-atmosphere-effects"));
    assert.ok(snapshot.activePluginIds.includes("maplibre-deckgl-viz"));
  });

  test("blocks activate, toggle, preparePlugin, runPluginHelper, settings, position, and URL params without loading", async () => {
    const manager = new PluginManager();
    const lazy = makeLazyBuiltIn("maplibre-sun", {
      activeByDefault: false,
      urlParameterNames: ["sun"],
    });
    manager.registerLazy(lazy.registration);
    manager.setDisabledPlugins(["maplibre-sun"]);

    const { app } = makeStubApp();

    assert.equal(manager.activate("maplibre-sun", app), false);
    manager.toggle("maplibre-sun", app);
    assert.equal(manager.isActive("maplibre-sun"), false);
    assert.equal(await manager.preparePlugin("maplibre-sun", app), undefined);
    let helperRan = false;
    const helperResult = await manager.runPluginHelper("maplibre-sun", app, () => {
      helperRan = true;
      return "ran";
    });
    assert.equal(helperRan, false);
    assert.equal(helperResult, undefined);
    assert.equal(manager.applyPluginState("maplibre-sun", app, { enabled: true }), false);
    manager.setMapControlPosition("maplibre-sun", app, "top-left");
    await manager.handleUrlParameters(new URLSearchParams("sun=1"), app, "ctx-1");

    assert.deepEqual(lazy.stats(), {
      loadCalls: 0,
      activateCalls: 0,
      deactivateCalls: 0,
      applyStateCalls: 0,
      urlCalls: 0,
    });
  });

  test("saved project restore skips disabled built-in without loading it while preserving saved state on round-trip", async () => {
    const manager = new PluginManager();
    const effects = makeLazyBuiltIn("maplibre-atmosphere-effects", { activeByDefault: true });
    manager.registerLazy(effects.registration);
    manager.setDisabledPlugins(["maplibre-atmosphere-effects"]);

    const savedProject: ProjectPluginState = {
      manifestUrls: [],
      activePluginIds: ["maplibre-atmosphere-effects"],
      mapControlPositions: { "maplibre-atmosphere-effects": "top-left" },
      settings: { "maplibre-atmosphere-effects": { haloColor: "#112233" } },
    };

    const { app } = makeStubApp();
    manager.restoreProjectState(savedProject, app);

    assert.equal(manager.isActive("maplibre-atmosphere-effects"), false);
    assert.equal(effects.stats().loadCalls, 0);
    assert.equal(effects.stats().applyStateCalls, 0);

    const roundTripped = manager.getProjectState();
    assert.ok(roundTripped.activePluginIds.includes("maplibre-atmosphere-effects"));
    assert.equal(roundTripped.mapControlPositions["maplibre-atmosphere-effects"], "top-left");
    assert.deepEqual(roundTripped.settings["maplibre-atmosphere-effects"], {
      haloColor: "#112233",
    });
  });

  test("dynamically disabling and re-enabling updates active plugins and restores defaultActive on policy clear", () => {
    const manager = new PluginManager();
    let deactivatedCount = 0;
    const eager: GeoLibrePlugin = {
      id: "maplibre-atmosphere-effects",
      name: "Atmospheric Effects",
      version: "1.0.0",
      activeByDefault: true,
      activate: () => true,
      deactivate: () => {
        deactivatedCount += 1;
      },
    };
    manager.register(eager);
    assert.equal(manager.isActive("maplibre-atmosphere-effects"), true);
    assert.equal(manager.isDefaultActive("maplibre-atmosphere-effects"), true);

    let notifications = 0;
    const unsubscribe = manager.subscribe(() => {
      notifications += 1;
    });

    const { app } = makeStubApp();
    const deactivated = manager.setDisabledPlugins(["maplibre-atmosphere-effects"], app);
    assert.deepEqual(deactivated, ["maplibre-atmosphere-effects"]);
    assert.equal(deactivatedCount, 1);
    assert.equal(manager.isActive("maplibre-atmosphere-effects"), false);
    assert.equal(manager.isDisabled("maplibre-atmosphere-effects"), true);
    assert.equal(manager.isDefaultActive("maplibre-atmosphere-effects"), false);
    assert.ok(notifications >= 1);

    // Clearing the policy (e.g. group policy sign-out) restores defaultActive.
    const prevNotifications = notifications;
    manager.setDisabledPlugins([], app);
    assert.equal(manager.isDisabled("maplibre-atmosphere-effects"), false);
    assert.equal(manager.isDefaultActive("maplibre-atmosphere-effects"), true);
    assert.equal(manager.getDisabledIds().length, 0);
    assert.ok(notifications > prevNotifications);

    // Registering an activeByDefault plugin while already disabled never marks it active.
    manager.setDisabledPlugins(["maplibre-deckgl-viz"]);
    manager.register({
      id: "maplibre-deckgl-viz",
      name: "Deck.gl Layer",
      version: "1.0.0",
      activeByDefault: true,
      activate: () => true,
      deactivate: () => {},
    });
    assert.equal(manager.isActive("maplibre-deckgl-viz"), false);
    assert.equal(manager.isDefaultActive("maplibre-deckgl-viz"), false);
    unsubscribe();
  });

  test("disabling a live plugin preserves its edited settings, position, and activation in snapshots", async () => {
    const manager = new PluginManager();
    const effects = makeLazyBuiltIn("maplibre-atmosphere-effects", { activeByDefault: true });
    manager.registerLazy(effects.registration);

    const { app } = makeStubApp();
    manager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: ["maplibre-atmosphere-effects"],
        mapControlPositions: { "maplibre-atmosphere-effects": "top-right" },
        settings: { "maplibre-atmosphere-effects": { haloColor: "#112233" } },
      },
      app,
    );
    await manager.pendingActivation("maplibre-atmosphere-effects");
    assert.equal(manager.isActive("maplibre-atmosphere-effects"), true);

    // Simulate user editing settings and moving the control before group policy disables it.
    manager.applyPluginState("maplibre-atmosphere-effects", app, { haloColor: "#ff0000" });
    manager.setMapControlPosition("maplibre-atmosphere-effects", app, "top-left");

    const deactivated = manager.setDisabledPlugins(["maplibre-atmosphere-effects"], app);
    assert.deepEqual(deactivated, ["maplibre-atmosphere-effects"]);
    assert.equal(effects.stats().deactivateCalls, 1);
    assert.equal(manager.isActive("maplibre-atmosphere-effects"), false);

    const snapshot = manager.getProjectState();
    assert.ok(snapshot.activePluginIds.includes("maplibre-atmosphere-effects"));
    assert.equal(snapshot.mapControlPositions["maplibre-atmosphere-effects"], "top-left");
    assert.deepEqual(snapshot.settings["maplibre-atmosphere-effects"], { haloColor: "#ff0000" });

    // A policy-triggered restore for the same project state (for example after
    // useExternalPluginsReady finishes rescanning) must keep the captured live
    // settings and activation intact, while a New Project reset clears them.
    const sameState: ProjectPluginState = {
      manifestUrls: [],
      activePluginIds: ["maplibre-atmosphere-effects"],
      mapControlPositions: { "maplibre-atmosphere-effects": "top-right" },
      settings: { "maplibre-atmosphere-effects": { haloColor: "#112233" } },
    };
    const sameManager = new PluginManager();
    const sameEffects = makeLazyBuiltIn("maplibre-atmosphere-effects", { activeByDefault: true });
    sameManager.registerLazy(sameEffects.registration);
    sameManager.restoreProjectState(sameState, app);
    await sameManager.pendingActivation("maplibre-atmosphere-effects");
    sameManager.applyPluginState("maplibre-atmosphere-effects", app, { haloColor: "#00ff00" });
    sameManager.setMapControlPosition("maplibre-atmosphere-effects", app, "top-left");
    sameManager.setDisabledPlugins(["maplibre-atmosphere-effects"], app);
    sameManager.restoreProjectState(sameState, app);
    const afterSameRestore = sameManager.getProjectState();
    assert.ok(afterSameRestore.activePluginIds.includes("maplibre-atmosphere-effects"));
    assert.equal(afterSameRestore.mapControlPositions["maplibre-atmosphere-effects"], "top-left");
    assert.deepEqual(afterSameRestore.settings["maplibre-atmosphere-effects"], {
      haloColor: "#00ff00",
    });

    // A New Project reset clears the policy snapshot.
    sameManager.restoreProjectState(null, app, { resetMissingSettings: true });
    const afterReset = sameManager.getProjectState();
    assert.ok(!afterReset.activePluginIds.includes("maplibre-atmosphere-effects"));
    assert.equal(afterReset.settings["maplibre-atmosphere-effects"], undefined);
  });

  test("re-enabling an inactive plugin restores helper-created settings cleared by teardown", async () => {
    const manager = new PluginManager();
    let storedImageState: unknown = undefined;
    const compImpl: GeoLibrePlugin = {
      id: "maplibre-gl-components",
      name: "Components",
      version: "1.0.0",
      activate: () => true,
      deactivate: () => {
        // Mirrors closeMaplibreComponentControls clearing helper-created controls.
        storedImageState = undefined;
      },
      getProjectState: () => storedImageState,
      applyProjectState: (_app, next) => {
        storedImageState = next;
        return true;
      },
    };
    let loaded = false;
    manager.registerLazy({
      metadata: {
        id: "maplibre-gl-components",
        name: "Components",
        version: "1.0.0",
        category: "map",
        hooks: ["getProjectState", "applyProjectState"],
      },
      peek: () => (loaded ? compImpl : undefined),
      load: async () => {
        loaded = true;
        return compImpl;
      },
    });

    const { app } = makeStubApp();
    manager.restoreProjectState(null, app);
    await manager.runPluginHelper("maplibre-gl-components", app, () => {
      storedImageState = { images: [{ id: "img-1", url: "https://example.com/logo.png" }] };
    });

    // Disabling tears down the helper control while preserving its settings in the snapshot.
    manager.setDisabledPlugins(["maplibre-gl-components"], app);
    assert.equal(storedImageState, undefined);
    assert.deepEqual(manager.getProjectState().settings["maplibre-gl-components"], {
      images: [{ id: "img-1", url: "https://example.com/logo.png" }],
    });

    // Re-enabling restores the captured settings back into the plugin so snapshots keep them.
    manager.setDisabledPlugins([], app);
    assert.deepEqual(manager.getProjectState().settings["maplibre-gl-components"], {
      images: [{ id: "img-1", url: "https://example.com/logo.png" }],
    });
  });

  test("disabling while lazy restore, helper preparation, or activation is in flight cancels pending work", async () => {
    const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
    const deferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    // 1. Pending lazy saved-settings restore on an inactive plugin.
    const restoreManager = new PluginManager();
    const restoreDeferred = deferred<GeoLibrePlugin>();
    let appliedCount = 0;
    const restoreImpl: GeoLibrePlugin = {
      id: "maplibre-atmosphere-effects",
      name: "Atmospheric Effects",
      version: "1.0.0",
      activate: () => true,
      deactivate: () => {},
      applyProjectState: () => {
        appliedCount += 1;
        return true;
      },
      getProjectState: () => ({ haloColor: "#abcdef" }),
    };
    let restoreLoaded = false;
    restoreManager.registerLazy({
      metadata: {
        id: "maplibre-atmosphere-effects",
        name: "Atmospheric Effects",
        version: "1.0.0",
        category: "map",
        hooks: ["applyProjectState", "getProjectState"],
      },
      peek: () => (restoreLoaded ? restoreImpl : undefined),
      load: async () => {
        const impl = await restoreDeferred.promise;
        restoreLoaded = true;
        return impl;
      },
    });
    const { app } = makeStubApp();
    restoreManager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: [],
        mapControlPositions: {},
        settings: { "maplibre-atmosphere-effects": { haloColor: "#abcdef" } },
      },
      app,
    );
    restoreManager.setDisabledPlugins(["maplibre-atmosphere-effects"], app);
    restoreDeferred.resolve(restoreImpl);
    await tick();
    assert.equal(appliedCount, 0);

    // 2. Pending preparePlugin / runPluginHelper disabled mid-load.
    const helperManager = new PluginManager();
    const helperDeferred = deferred<GeoLibrePlugin>();
    let helperApplyCalls = 0;
    let helperRan = false;
    const helperImpl: GeoLibrePlugin = {
      id: "maplibre-gl-components",
      name: "Components",
      version: "1.0.0",
      activate: () => true,
      deactivate: () => {},
      applyProjectState: () => {
        helperApplyCalls += 1;
        return true;
      },
    };
    let helperLoaded = false;
    helperManager.registerLazy({
      metadata: {
        id: "maplibre-gl-components",
        name: "Components",
        version: "1.0.0",
        category: "map",
        hooks: ["applyProjectState"],
      },
      peek: () => (helperLoaded ? helperImpl : undefined),
      load: async () => {
        const impl = await helperDeferred.promise;
        helperLoaded = true;
        return impl;
      },
    });
    const helperPromise = helperManager.runPluginHelper("maplibre-gl-components", app, () => {
      helperRan = true;
      return "ran";
    });
    helperManager.setDisabledPlugins(["maplibre-gl-components"], app);
    helperDeferred.resolve(helperImpl);
    await assert.rejects(helperPromise, (err: unknown) => {
      return err instanceof PluginOperationSupersededError;
    });
    assert.equal(helperApplyCalls, 0);
    assert.equal(helperRan, false);

    // 3. Pending async activation disabled before chunk resolves.
    const actManager = new PluginManager();
    const actDeferred = deferred<GeoLibrePlugin>();
    let actActivateCalls = 0;
    const actImpl: GeoLibrePlugin = {
      id: "geolibre-sun",
      name: "Sun",
      version: "1.0.0",
      activate: () => {
        actActivateCalls += 1;
        return true;
      },
      deactivate: () => {},
    };
    let actLoaded = false;
    actManager.registerLazy({
      metadata: {
        id: "geolibre-sun",
        name: "Sun",
        version: "1.0.0",
        category: "map",
        hooks: [],
      },
      peek: () => (actLoaded ? actImpl : undefined),
      load: async () => {
        const impl = await actDeferred.promise;
        actLoaded = true;
        return impl;
      },
    });
    const activation = actManager.activate("geolibre-sun", app);
    actManager.setDisabledPlugins(["geolibre-sun"], app);
    actDeferred.resolve(actImpl);
    assert.equal(await activation, false);
    assert.equal(actManager.isActive("geolibre-sun"), false);
    assert.equal(actActivateCalls, 0);

    // 4. Disable-then-reenable during prepare still rejects the cancelled helper,
    // while a new helper started after re-enable succeeds.
    const toggleManager = new PluginManager();
    const toggleDeferred = deferred<GeoLibrePlugin>();
    let toggleHelperRan = 0;
    const toggleImpl: GeoLibrePlugin = {
      id: "maplibre-gl-components",
      name: "Components",
      version: "1.0.0",
      activate: () => true,
      deactivate: () => {},
    };
    let toggleLoaded = false;
    toggleManager.registerLazy({
      metadata: {
        id: "maplibre-gl-components",
        name: "Components",
        version: "1.0.0",
        category: "map",
        hooks: [],
      },
      peek: () => (toggleLoaded ? toggleImpl : undefined),
      load: async () => {
        const impl = await toggleDeferred.promise;
        toggleLoaded = true;
        return impl;
      },
    });
    const staleHelper = toggleManager.runPluginHelper("maplibre-gl-components", app, () => {
      toggleHelperRan += 1;
      return "stale";
    });
    toggleManager.setDisabledPlugins(["maplibre-gl-components"], app);
    toggleManager.setDisabledPlugins([], app);
    const freshHelper = toggleManager.runPluginHelper("maplibre-gl-components", app, () => {
      toggleHelperRan += 1;
      return "fresh";
    });
    toggleDeferred.resolve(toggleImpl);
    await assert.rejects(staleHelper, (err: unknown) => {
      return err instanceof PluginOperationSupersededError;
    });
    assert.equal(await freshHelper, "fresh");
    assert.equal(toggleHelperRan, 1);

    // 5. Disabling an inactive plugin whose implementation was loaded via helper
    // tears down helper-opened UI without loading untouched lazy plugins.
    const helperUiManager = new PluginManager();
    const loadedComp = makeLazyBuiltIn("maplibre-gl-components", { activeByDefault: false });
    const untouched = makeLazyBuiltIn("geolibre-sun", { activeByDefault: false });
    helperUiManager.registerLazy(loadedComp.registration);
    helperUiManager.registerLazy(untouched.registration);
    await helperUiManager.runPluginHelper("maplibre-gl-components", app, () => "opened-colorbar");
    assert.equal(helperUiManager.isActive("maplibre-gl-components"), false);
    assert.equal(loadedComp.stats().loadCalls, 1);
    helperUiManager.setDisabledPlugins(["maplibre-gl-components", "geolibre-sun"], app);
    assert.equal(loadedComp.stats().deactivateCalls, 1);
    assert.equal(untouched.stats().loadCalls, 0);
    assert.equal(untouched.stats().deactivateCalls, 0);
  });
});

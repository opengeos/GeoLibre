import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { PluginManager } from "../packages/plugins/src/plugin-manager";
import {
  __resetToolbarMenuRegistryForTests,
  getToolbarMenusSnapshot,
  registerToolbarMenu,
} from "../packages/plugins/src/toolbar-menu-registry";
import {
  __resetRightPanelRegistryForTests,
  collapseRightPanel,
  getRightPanel,
  getRightPanelSnapshot,
  openRightPanel,
  registerRightPanel,
} from "../packages/plugins/src/right-panel-registry";
import {
  __resetFloatingPanelRegistryForTests,
  getFloatingPanel,
  registerFloatingPanel,
} from "../packages/plugins/src/floating-panel-registry";
import {
  ensureSharedDeckOverlay,
  setPluginDeckLayers,
  setSharedDeckLayers,
} from "../packages/plugins/src/plugins/shared-deck-overlay";
import type { GeoLibreAppAPI, GeoLibrePlugin } from "../packages/plugins/src/types";

/** The panel a plugin hands to `registerRightPanel`. */
type RightPanel = Parameters<NonNullable<GeoLibreAppAPI["registerRightPanel"]>>[0];

const app = {} as GeoLibreAppAPI;

function testPlugin(patch: Partial<GeoLibrePlugin> = {}): GeoLibrePlugin {
  return {
    id: "url-loader",
    name: "URL Loader",
    version: "0.1.0",
    activate: () => undefined,
    deactivate: () => undefined,
    ...patch,
  };
}

describe("PluginManager map protocol ownership", () => {
  const load = async () => ({ data: new ArrayBuffer(0) });

  it("releases surviving protocols and rejects registration from stale scopes", () => {
    const manager = new PluginManager();
    const released: string[] = [];
    const host = {
      registerMapProtocol: (scheme: string) => () => released.push(scheme),
    } as unknown as GeoLibreAppAPI;
    let scoped!: GeoLibreAppAPI;
    let dispose!: () => void;
    manager.register(
      testPlugin({
        activate: (api) => {
          if (!api.registerMapProtocol) throw new Error("Missing protocol registration");
          scoped = api;
          dispose = api.registerMapProtocol("manual", load);
          api.registerMapProtocol("automatic", load);
        },
      }),
    );
    assert.equal(manager.activate("url-loader", host), true);
    dispose();
    dispose();
    manager.deactivate("url-loader", host);
    assert.deepEqual(released, ["manual", "automatic"]);
    assert.throws(() => scoped.registerMapProtocol?.("stale", load), /active plugin/);
  });

  it("releases protocols when a plugin declines activation", () => {
    const manager = new PluginManager();
    let released = false;
    const host = {
      registerMapProtocol: () => () => {
        released = true;
      },
    } as unknown as GeoLibreAppAPI;
    manager.register(
      testPlugin({
        activate: (api) => {
          api.registerMapProtocol?.("failed", load);
          return false;
        },
      }),
    );
    assert.equal(manager.activate("url-loader", host), false);
    assert.equal(released, true);
  });

  it("lets a plugin that stays active through a renderer swap keep registering", () => {
    const manager = new PluginManager();
    let renderer = "maplibre";
    const host = {
      getMapRenderer: () => renderer,
      registerMapProtocol: () => () => undefined,
    } as unknown as GeoLibreAppAPI;
    let scoped!: GeoLibreAppAPI;
    manager.register(
      testPlugin({
        sessionScoped: true,
        engines: ["maplibre", "cesium"],
        activate: (api) => {
          scoped = api;
        },
      }),
    );
    manager.restoreProjectState(null, host);
    assert.equal(manager.activate("url-loader", host), true);
    renderer = "cesium";
    manager.restoreProjectState(null, host);
    assert.equal(manager.isActive("url-loader"), true);
    assert.doesNotThrow(() => scoped.registerMapProtocol?.("after-swap", load));
  });
});

describe("PluginManager exclusive groups", () => {
  it("deactivates the active sibling before activating another group member", () => {
    const calls: string[] = [];
    const manager = new PluginManager();
    manager.register(
      testPlugin({
        id: "stac-catalogs",
        exclusiveGroup: "stac-browser",
        activate: () => {
          calls.push("activate:stac");
        },
        deactivate: () => {
          calls.push("deactivate:stac");
        },
      }),
    );
    manager.register(
      testPlugin({
        id: "planet-open-data",
        exclusiveGroup: "stac-browser",
        activate: () => {
          calls.push("activate:planet");
        },
        deactivate: () => {
          calls.push("deactivate:planet");
        },
      }),
    );

    manager.activate("stac-catalogs", app);
    manager.activate("planet-open-data", app);

    assert.equal(manager.isActive("stac-catalogs"), false);
    assert.equal(manager.isActive("planet-open-data"), true);
    assert.deepEqual(calls, ["activate:stac", "deactivate:stac", "activate:planet"]);
  });

  it("restores the displaced sibling after activation failures", async () => {
    for (const failure of ["false", "throw", "reject"] as const) {
      const manager = new PluginManager();
      let siblingActivations = 0;
      manager.register(
        testPlugin({
          id: "working",
          exclusiveGroup: "viewer",
          activate: () => {
            siblingActivations += 1;
          },
        }),
      );
      manager.register(
        testPlugin({
          id: "failing",
          exclusiveGroup: "viewer",
          activate: () => {
            if (failure === "false") return false;
            if (failure === "throw") throw new Error("sync failure");
            return Promise.reject(new Error("async failure"));
          },
        }),
      );
      manager.activate("working", app);

      if (failure === "throw") {
        assert.throws(() => manager.activate("failing", app), /sync failure/);
      } else {
        assert.equal(await manager.activate("failing", app), false);
      }

      assert.equal(manager.isActive("working"), true);
      assert.equal(manager.isActive("failing"), false);
      assert.equal(siblingActivations, 2);
    }
  });

  it("isolates synchronous displaced-sibling restore failures and allows activation retry", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      const manager = new PluginManager();
      let siblingCalls = 0;
      let targetAttempts = 0;
      manager.register(
        testPlugin({
          id: "sibling",
          exclusiveGroup: "viewer",
          activate: () => {
            siblingCalls += 1;
            if (siblingCalls === 2) throw new Error("restore boom");
          },
        }),
      );
      manager.register(
        testPlugin({
          id: "target",
          exclusiveGroup: "viewer",
          activate: () => {
            targetAttempts += 1;
            if (targetAttempts === 1) return Promise.reject(new Error("mount boom"));
            return Promise.resolve(true);
          },
        }),
      );

      manager.activate("sibling", app);
      manager.toggle("target", app);
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(manager.isActive("target"), false);
      assert.equal(manager.isActive("sibling"), false);
      assert.deepEqual(rejections, []);

      // A later activation retries instead of returning a stale rejected promise.
      assert.equal(await manager.activate("target", app), true);
      assert.equal(manager.isActive("target"), true);
      assert.equal(targetAttempts, 2);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("keeps only the last requested group member active during project restore", () => {
    const manager = new PluginManager();
    const activations: string[] = [];
    for (const id of ["stac", "planet"]) {
      manager.register(
        testPlugin({
          id,
          exclusiveGroup: "stac-browser",
          activate: () => {
            activations.push(id);
          },
        }),
      );
    }

    manager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: ["stac", "planet"],
        mapControlPositions: {},
        settings: {},
      },
      app,
    );

    assert.equal(manager.isActive("stac"), false);
    assert.equal(manager.isActive("planet"), true);
    assert.deepEqual(activations, ["planet"]);
  });
});

describe("PluginManager URL parameters", () => {
  it("runs matching active plugin URL parameter handlers once per context", async () => {
    const calls: string[] = [];
    const manager = new PluginManager();

    manager.register(
      testPlugin({
        urlParameterNames: [" data ", "", "data"],
        handleUrlParameters: (_app, params) => {
          calls.push(params.get("data") ?? "");
        },
      }),
    );
    manager.register(
      testPlugin({
        id: "unmatched-loader",
        urlParameterNames: ["missing"],
        handleUrlParameters: () => {
          calls.push("unmatched");
        },
      }),
    );
    manager.register(
      testPlugin({
        id: "undeclared-loader",
        handleUrlParameters: () => {
          calls.push("undeclared");
        },
      }),
    );
    manager.activate("url-loader", app);
    manager.activate("unmatched-loader", app);
    manager.activate("undeclared-loader", app);

    await manager.handleUrlParameters(
      new URLSearchParams("data=https%3A%2F%2Fexample.com%2Fdata.geojson"),
      app,
      "project-1",
    );
    await manager.handleUrlParameters(
      new URLSearchParams("data=https%3A%2F%2Fexample.com%2Fdata.geojson"),
      app,
      "project-1",
    );
    await manager.handleUrlParameters(new URLSearchParams("other=value"), app, "project-2");
    await manager.handleUrlParameters(
      new URLSearchParams("data=https%3A%2F%2Fexample.com%2Fnext.geojson"),
      app,
      "project-2",
    );

    assert.deepEqual(calls, [
      "https://example.com/data.geojson",
      "https://example.com/next.geojson",
    ]);
  });

  it("dispatches to one plugin alone when asked, without a second run later", async () => {
    const calls: string[] = [];
    const manager = new PluginManager();
    for (const id of ["first", "late"]) {
      manager.register(
        testPlugin({
          id,
          urlParameterNames: ["data"],
          handleUrlParameters: () => {
            calls.push(id);
          },
        }),
      );
    }

    // A new context, as when a plugin rewrote the address: "first" must not run.
    await manager.handleUrlParameters(new URLSearchParams("data=1"), app, "ctx", "late");
    assert.deepEqual(calls, ["late"]);
    assert.equal(manager.isActive("first"), false);

    await manager.handleUrlParameters(new URLSearchParams("data=1"), app, "ctx");
    assert.deepEqual(calls, ["late", "first"]);
  });

  it("activates an installed-but-inactive plugin that owns a present parameter", async () => {
    const calls: string[] = [];
    const activateApps: GeoLibreAppAPI[] = [];
    const manager = new PluginManager();

    manager.register(
      testPlugin({
        id: "deep-link-loader",
        urlParameterNames: ["data"],
        activate: (a) => {
          activateApps.push(a);
        },
        handleUrlParameters: (_app, params) => {
          calls.push(params.get("data") ?? "");
        },
      }),
    );
    assert.equal(manager.isActive("deep-link-loader"), false);

    await manager.handleUrlParameters(new URLSearchParams("data=ds.zip"), app, "ctx");

    assert.equal(manager.isActive("deep-link-loader"), true);
    assert.deepEqual(calls, ["ds.zip"]);
    // Activated exactly once, with the app passed to handleUrlParameters.
    assert.deepEqual(activateApps, [app]);

    // Second dispatch for the same context: dedup means neither the handler
    // nor activation re-fires for the auto-activated plugin.
    await manager.handleUrlParameters(new URLSearchParams("data=ds.zip"), app, "ctx");
    assert.deepEqual(calls, ["ds.zip"]);
    assert.deepEqual(activateApps, [app]);
  });

  it("leaves an inactive plugin inactive when its parameter is absent", async () => {
    const manager = new PluginManager();
    let activated = false;

    manager.register(
      testPlugin({
        id: "deep-link-loader",
        urlParameterNames: ["data"],
        activate: () => {
          activated = true;
        },
        handleUrlParameters: () => undefined,
      }),
    );

    await manager.handleUrlParameters(new URLSearchParams("other=1"), app, "ctx");

    assert.equal(activated, false);
    assert.equal(manager.isActive("deep-link-loader"), false);
  });

  it("does not run a plugin whose activation is refused", async () => {
    const calls: string[] = [];
    const manager = new PluginManager();

    manager.register(
      testPlugin({
        id: "refuses-activation",
        urlParameterNames: ["data"],
        activate: () => false,
        handleUrlParameters: () => {
          calls.push("ran");
        },
      }),
    );

    await manager.handleUrlParameters(new URLSearchParams("data=ds.zip"), app, "ctx");

    assert.equal(manager.isActive("refuses-activation"), false);
    assert.deepEqual(calls, []);
  });

  it("awaits async handlers in registration order", async () => {
    const calls: string[] = [];
    const manager = new PluginManager();

    manager.register(
      testPlugin({
        id: "slow-loader",
        urlParameterNames: ["data"],
        handleUrlParameters: async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          calls.push("slow");
        },
      }),
    );
    manager.register(
      testPlugin({
        id: "fast-loader",
        urlParameterNames: ["data"],
        handleUrlParameters: () => {
          calls.push("fast");
        },
      }),
    );
    manager.activate("slow-loader", app);
    manager.activate("fast-loader", app);

    await manager.handleUrlParameters(new URLSearchParams("data=value"), app, "project-1");

    assert.deepEqual(calls, ["slow", "fast"]);
  });

  it("keeps running handlers after one plugin throws", async () => {
    const calls: string[] = [];
    const manager = new PluginManager();

    manager.register(
      testPlugin({
        id: "broken-loader",
        urlParameterNames: ["data"],
        handleUrlParameters: () => {
          throw new Error("boom");
        },
      }),
    );
    manager.register(
      testPlugin({
        id: "working-loader",
        urlParameterNames: ["data"],
        handleUrlParameters: () => {
          calls.push("working");
        },
      }),
    );
    manager.activate("broken-loader", app);
    manager.activate("working-loader", app);

    await manager.handleUrlParameters(new URLSearchParams("data=value"), app, "project-1");

    assert.deepEqual(calls, ["working"]);
  });

  it("retries a plugin whose handler failed on a later dispatch", async () => {
    const calls: string[] = [];
    let shouldFail = true;
    const manager = new PluginManager();

    manager.register(
      testPlugin({
        urlParameterNames: ["data"],
        handleUrlParameters: () => {
          if (shouldFail) {
            shouldFail = false;
            throw new Error("boom");
          }
          calls.push("handled");
        },
      }),
    );
    manager.activate("url-loader", app);

    // The first dispatch fails, the second retries and succeeds, and the
    // third is deduped as handled.
    await manager.handleUrlParameters(new URLSearchParams("data=value"), app, "project-1");
    await manager.handleUrlParameters(new URLSearchParams("data=value"), app, "project-1");
    await manager.handleUrlParameters(new URLSearchParams("data=value"), app, "project-1");

    assert.deepEqual(calls, ["handled"]);
  });

  it("ignores calls without any URL parameters", async () => {
    const calls: string[] = [];
    const manager = new PluginManager();

    manager.register(
      testPlugin({
        urlParameterNames: ["data"],
        handleUrlParameters: () => {
          calls.push("handled");
        },
      }),
    );
    manager.activate("url-loader", app);

    await manager.handleUrlParameters(new URLSearchParams(""), app, "ctx");

    assert.deepEqual(calls, []);
  });

  it("evicts the oldest context once the retained context limit is exceeded", async () => {
    const calls: string[] = [];
    const manager = new PluginManager();

    manager.register(
      testPlugin({
        urlParameterNames: ["data"],
        handleUrlParameters: (_app, params) => {
          calls.push(params.get("data") ?? "");
        },
      }),
    );
    manager.activate("url-loader", app);

    // Handle the first context, then push it out of the bounded dedup map
    // with eight newer contexts (MAX_HANDLED_URL_CONTEXTS = 8).
    await manager.handleUrlParameters(new URLSearchParams("data=first"), app, "ctx-first");
    for (let i = 0; i < 8; i += 1) {
      await manager.handleUrlParameters(new URLSearchParams(`data=${i}`), app, `ctx-${i}`);
    }
    // The evicted context is treated as new again and re-runs the handler.
    await manager.handleUrlParameters(new URLSearchParams("data=first"), app, "ctx-first");

    assert.deepEqual(calls, ["first", "0", "1", "2", "3", "4", "5", "6", "7", "first"]);
  });

  it("does not evict an in-flight context from the dedup map", async () => {
    const calls: string[] = [];
    const resolvers: Array<() => void> = [];
    const manager = new PluginManager();

    manager.register(
      testPlugin({
        urlParameterNames: ["data"],
        handleUrlParameters: async (_app, params) => {
          const value = params.get("data") ?? "";
          if (value === "first") {
            await new Promise<void>((resolve) => {
              resolvers.push(resolve);
            });
          }
          calls.push(value);
        },
      }),
    );
    manager.activate("url-loader", app);

    // Suspend the first context, overflow the dedup map with eight newer
    // contexts, then settle the first dispatch and re-dispatch its context.
    // The in-flight context must survive eviction so the repeat is deduped.
    const firstCall = manager.handleUrlParameters(
      new URLSearchParams("data=first"),
      app,
      "ctx-first",
    );
    for (let i = 0; i < 8; i += 1) {
      await manager.handleUrlParameters(new URLSearchParams(`data=${i}`), app, `ctx-${i}`);
    }
    for (const resolve of resolvers) resolve();
    await firstCall;
    await manager.handleUrlParameters(new URLSearchParams("data=first"), app, "ctx-first");

    assert.deepEqual(calls, ["0", "1", "2", "3", "4", "5", "6", "7", "first"]);
  });

  it("keeps dedup state for overlapping calls with different contexts", async () => {
    const calls: string[] = [];
    const resolvers: Array<() => void> = [];
    const manager = new PluginManager();

    manager.register(
      testPlugin({
        urlParameterNames: ["data"],
        handleUrlParameters: async (_app, params) => {
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          calls.push(params.get("data") ?? "");
        },
      }),
    );
    manager.activate("url-loader", app);

    // Start two fire-and-forget calls with different context keys, then
    // re-dispatch the first context while both handlers are still suspended.
    const callA = manager.handleUrlParameters(new URLSearchParams("data=a"), app, "ctx-a");
    const callB = manager.handleUrlParameters(new URLSearchParams("data=b"), app, "ctx-b");
    const callARepeat = manager.handleUrlParameters(new URLSearchParams("data=a"), app, "ctx-a");
    for (const resolve of resolvers) resolve();
    await Promise.all([callA, callB, callARepeat]);

    assert.deepEqual(calls, ["a", "b"]);
  });

  it("does not re-run a handled context after deactivate and reactivate", async () => {
    const calls: string[] = [];
    const manager = new PluginManager();

    manager.register(
      testPlugin({
        urlParameterNames: ["data"],
        handleUrlParameters: () => {
          calls.push("handled");
        },
      }),
    );
    manager.activate("url-loader", app);

    await manager.handleUrlParameters(new URLSearchParams("data=value"), app, "project-1");
    manager.deactivate("url-loader", app);
    manager.activate("url-loader", app);
    await manager.handleUrlParameters(new URLSearchParams("data=value"), app, "project-1");

    assert.deepEqual(calls, ["handled"]);
  });
});

describe("PluginManager async activation", () => {
  it("rolls back the active state when an async mount resolves false", async () => {
    const deactivations: string[] = [];
    const manager = new PluginManager();
    let resolveMount: (value: boolean) => void = () => {};

    manager.register(
      testPlugin({
        id: "async-plugin",
        activate: () =>
          new Promise<boolean>((resolve) => {
            resolveMount = resolve;
          }),
        deactivate: () => {
          deactivations.push("async-plugin");
        },
      }),
    );

    const activation = manager.activate("async-plugin", app);
    const repeatedActivation = manager.activate("async-plugin", app);
    // Optimistically active while the mount is in flight.
    assert.equal(manager.isActive("async-plugin"), true);
    assert.equal(repeatedActivation, activation);

    resolveMount(false);
    assert.equal(await activation, false);

    // A failed mount reverts the menu and tears down the partial activation.
    assert.equal(manager.isActive("async-plugin"), false);
    assert.deepEqual(deactivations, ["async-plugin"]);
  });

  it("rolls back the active state when an async mount rejects", async () => {
    const manager = new PluginManager();

    manager.register(
      testPlugin({
        id: "rejecting-plugin",
        activate: () => Promise.reject(new Error("chunk failed to load")),
      }),
    );

    const activation = manager.activate("rejecting-plugin", app);
    assert.equal(await activation, false);

    assert.equal(manager.isActive("rejecting-plugin"), false);
  });

  it("keeps the plugin active when the async mount succeeds", async () => {
    const manager = new PluginManager();

    manager.register(
      testPlugin({
        id: "ok-plugin",
        activate: () => Promise.resolve(true),
      }),
    );

    const activation = manager.activate("ok-plugin", app);
    assert.equal(await activation, true);

    assert.equal(manager.isActive("ok-plugin"), true);
  });

  it("rolls back a restored project's failed async activation", async () => {
    const manager = new PluginManager();
    let resolveMount: (value: boolean) => void = () => {};

    manager.register(
      testPlugin({
        id: "restored-plugin",
        activate: () =>
          new Promise<boolean>((resolve) => {
            resolveMount = resolve;
          }),
      }),
    );

    // Re-opening a saved project that had the plugin active goes through
    // restoreProjectState, not the interactive activate() path.
    manager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: ["restored-plugin"],
        mapControlPositions: {},
        settings: {},
      },
      app,
    );
    assert.equal(manager.isActive("restored-plugin"), true);

    resolveMount(false);
    await Promise.resolve();
    await Promise.resolve();

    // The chunk failed to mount, so the menu must not keep showing it active.
    assert.equal(manager.isActive("restored-plugin"), false);
  });

  it("does not revert when the user deactivates before the mount fails", async () => {
    const manager = new PluginManager();
    let resolveMount: (value: boolean) => void = () => {};

    manager.register(
      testPlugin({
        id: "race-plugin",
        activate: () =>
          new Promise<boolean>((resolve) => {
            resolveMount = resolve;
          }),
      }),
    );

    manager.activate("race-plugin", app);
    manager.deactivate("race-plugin", app);
    assert.equal(manager.isActive("race-plugin"), false);

    // A late failure for an already-inactive plugin must be a no-op.
    resolveMount(false);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(manager.isActive("race-plugin"), false);
  });

  it("does not let a stale failure revert a newer reactivation", async () => {
    const manager = new PluginManager();
    const resolvers: Array<(value: boolean) => void> = [];

    manager.register(
      testPlugin({
        id: "reactivated-plugin",
        activate: () =>
          new Promise<boolean>((resolve) => {
            resolvers.push(resolve);
          }),
      }),
    );

    // First activation (its mount is still pending).
    manager.activate("reactivated-plugin", app);
    // User deactivates, then reactivates before the first mount settles.
    manager.deactivate("reactivated-plugin", app);
    manager.activate("reactivated-plugin", app);
    assert.equal(manager.isActive("reactivated-plugin"), true);

    // The first (now superseded) activation fails. It must not roll back the
    // newer activation that is still mounting.
    resolvers[0](false);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(manager.isActive("reactivated-plugin"), true);

    // The newer activation then succeeds and stays active.
    resolvers[1](true);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(manager.isActive("reactivated-plugin"), true);
  });

  it("does not let an unregistered plugin's activation revert its replacement", async () => {
    const manager = new PluginManager();
    let resolveOldMount: (value: boolean) => void = () => {};
    let replacementDeactivations = 0;

    manager.register(
      testPlugin({
        id: "replaceable-plugin",
        activate: () =>
          new Promise<boolean>((resolve) => {
            resolveOldMount = resolve;
          }),
      }),
    );
    const oldActivation = manager.activate("replaceable-plugin", app);
    manager.unregister("replaceable-plugin", app);
    manager.register(
      testPlugin({
        id: "replaceable-plugin",
        deactivate: () => {
          replacementDeactivations += 1;
        },
      }),
    );

    assert.equal(await manager.activate("replaceable-plugin", app), true);
    resolveOldMount(false);
    assert.equal(await oldActivation, false);
    assert.equal(manager.isActive("replaceable-plugin"), true);
    assert.equal(replacementDeactivations, 0);
  });

  it("starts a fresh activation after project restore deactivates a pending mount", async () => {
    const manager = new PluginManager();
    const resolvers: Array<(value: boolean) => void> = [];
    let activationCalls = 0;

    manager.register(
      testPlugin({
        id: "restore-race-plugin",
        activate: () => {
          activationCalls += 1;
          return new Promise<boolean>((resolve) => {
            resolvers.push(resolve);
          });
        },
      }),
    );
    const firstActivation = manager.activate("restore-race-plugin", app);
    manager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: [],
        mapControlPositions: {},
        settings: {},
      },
      app,
    );
    const secondActivation = manager.activate("restore-race-plugin", app);

    assert.equal(activationCalls, 2);
    assert.notEqual(secondActivation, firstActivation);
    resolvers[0](true);
    resolvers[1](true);
    assert.equal(await firstActivation, false);
    assert.equal(await secondActivation, true);
    assert.equal(manager.isActive("restore-race-plugin"), true);
  });
});

describe("PluginManager restore while a chosen plugin is loading", () => {
  /** Registers "catalog", whose activation settles when `finish` is called. */
  function loadingCatalog(manager: PluginManager, patch: Partial<GeoLibrePlugin> = {}) {
    let finish!: (mounted: boolean) => void;
    const loaded = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    manager.register(testPlugin({ id: "catalog", activate: () => loaded, ...patch }));
    return finish;
  }

  it("keeps it on beside the default plugins", async () => {
    const manager = new PluginManager();
    let teardowns = 0;
    manager.register(testPlugin({ id: "layer-control", activeByDefault: true }));
    const finish = loadingCatalog(manager, {
      deactivate: () => {
        teardowns += 1;
      },
    });

    const activation = manager.activate("catalog", app);
    manager.restoreProjectState(null, app, { keepChoices: ["catalog"] });
    finish(true);

    assert.equal(await activation, true);
    assert.equal(teardowns, 0);
    assert.deepEqual(manager.getProjectState().activePluginIds, ["layer-control", "catalog"]);
  });

  it("lets it win its exclusive group over the plugin the project lists", async () => {
    const manager = new PluginManager();
    const finish = loadingCatalog(manager, { exclusiveGroup: "stac-browser" });
    manager.register(testPlugin({ id: "sibling", exclusiveGroup: "stac-browser" }));

    const activation = manager.activate("catalog", app);
    manager.restoreProjectState(
      { manifestUrls: [], activePluginIds: ["sibling"], mapControlPositions: {}, settings: {} },
      app,
      { keepChoices: ["catalog"] },
    );
    finish(true);

    assert.equal(await activation, true);
    assert.deepEqual(manager.getProjectState().activePluginIds, ["catalog"]);
  });

  describe("when it fails to load after it displaced the plugin the project lists", () => {
    const listing = (id: string) => ({
      manifestUrls: [],
      activePluginIds: [id],
      mapControlPositions: {},
      settings: {},
    });

    function displaceSibling() {
      const manager = new PluginManager();
      const finish = loadingCatalog(manager, { exclusiveGroup: "stac-browser" });
      for (const id of ["sibling", "other-sibling"]) {
        manager.register(testPlugin({ id, exclusiveGroup: "stac-browser" }));
      }
      const activation = manager.activate("catalog", app);
      manager.restoreProjectState(listing("sibling"), app, { keepChoices: ["catalog"] });
      return { manager, finish, activation };
    }

    it("brings that plugin up instead", async () => {
      const { manager, finish, activation } = displaceSibling();
      finish(false);
      assert.equal(await activation, false);
      assert.deepEqual(manager.getProjectState().activePluginIds, ["sibling"]);
    });

    it("follows the newest restore", async () => {
      const { manager, finish, activation } = displaceSibling();
      manager.restoreProjectState(listing("other-sibling"), app, { keepChoices: ["catalog"] });
      finish(false);
      await activation;
      assert.deepEqual(manager.getProjectState().activePluginIds, ["other-sibling"]);
    });

    it("leaves that plugin off when a newer restore no longer lists it", async () => {
      const { manager, finish, activation } = displaceSibling();
      manager.restoreProjectState({ ...listing("sibling"), activePluginIds: [] }, app, {
        keepChoices: ["catalog"],
      });
      finish(false);
      await activation;
      assert.deepEqual(manager.getProjectState().activePluginIds, []);
    });

    it("leaves a plugin off that was on before the choice when the restore does not list it", async () => {
      const manager = new PluginManager();
      const finish = loadingCatalog(manager, { exclusiveGroup: "stac-browser" });
      manager.register(testPlugin({ id: "sibling", exclusiveGroup: "stac-browser" }));
      manager.activate("sibling", app);
      const activation = manager.activate("catalog", app);
      manager.restoreProjectState({ ...listing("sibling"), activePluginIds: [] }, app, {
        keepChoices: ["catalog"],
      });
      finish(false);
      await activation;
      assert.deepEqual(manager.getProjectState().activePluginIds, []);
    });

    it("leaves that plugin off when a replacement with the same id fails", async () => {
      const { manager, finish, activation } = displaceSibling();
      finish(true);
      assert.equal(await activation, true);

      manager.unregister("catalog", app);
      manager.register(testPlugin({ id: "catalog", activate: async () => false }));
      assert.equal(await manager.activate("catalog", app), false);
      assert.deepEqual(manager.getProjectState().activePluginIds, []);
    });

    it("leaves that plugin off when a later try fails", async () => {
      const manager = new PluginManager();
      const results = [Promise.resolve(true), Promise.resolve(false)];
      manager.register(
        testPlugin({
          id: "catalog",
          exclusiveGroup: "stac-browser",
          activate: () => results.shift(),
        }),
      );
      manager.register(testPlugin({ id: "sibling", exclusiveGroup: "stac-browser" }));
      const first = manager.activate("catalog", app);
      manager.restoreProjectState(listing("sibling"), app, { keepChoices: ["catalog"] });
      assert.equal(await first, true);

      manager.deactivate("catalog", app);
      assert.equal(await manager.activate("catalog", app), false);
      assert.deepEqual(manager.getProjectState().activePluginIds, []);
    });

    it("leaves that plugin off when the user switched the choice off again", async () => {
      const { manager, finish, activation } = displaceSibling();
      manager.deactivate("catalog", app);
      finish(false);
      await activation;
      assert.deepEqual(manager.getProjectState().activePluginIds, []);
    });
  });

  it("still rolls it back when it fails to load", async () => {
    const manager = new PluginManager();
    const finish = loadingCatalog(manager);

    const activation = manager.activate("catalog", app);
    manager.restoreProjectState(null, app, { keepChoices: ["catalog"] });
    assert.equal(manager.isActive("catalog"), true);
    finish(false);

    assert.equal(await activation, false);
    assert.equal(manager.isActive("catalog"), false);
  });

  it("still switches it off when the map was replaced or changed its engine", async () => {
    for (const [engine, mapReplaced] of [
      ["maplibre", true],
      ["mapbox", false],
    ] as const) {
      const manager = new PluginManager();
      const finish = loadingCatalog(manager, { engines: ["maplibre", "mapbox"] });
      manager.restoreProjectState(null, app);

      const activation = manager.activate("catalog", app);
      const nextApp = { getMapRenderer: () => engine } as GeoLibreAppAPI;
      manager.restoreProjectState(null, nextApp, { mapReplaced, keepChoices: ["catalog"] });
      finish(true);

      assert.equal(await activation, false);
      assert.equal(manager.isActive("catalog"), false);
    }
  });

  it("does not bring back one that a policy disabled", async () => {
    const manager = new PluginManager();
    const finish = loadingCatalog(manager);

    const activation = manager.activate("catalog", app);
    manager.setDisabledPlugins(["catalog"], app);
    manager.restoreProjectState(null, app, { keepChoices: ["catalog"] });
    finish(true);

    assert.equal(await activation, false);
    assert.equal(manager.isActive("catalog"), false);
  });
});

describe("PluginManager restore after a choice the project does not know", () => {
  const listing = (...activePluginIds: string[]) => ({
    manifestUrls: [],
    activePluginIds,
    mapControlPositions: {},
    settings: {},
  });
  const activeIds = (manager: PluginManager) => manager.getProjectState().activePluginIds;

  it("keeps a mounted plugin on without mounting it again", () => {
    const manager = new PluginManager();
    let mounts = 0;
    manager.register(testPlugin({ id: "layer-control", activeByDefault: true }));
    manager.register(testPlugin({ id: "catalog", activate: () => void (mounts += 1) }));
    manager.activate("catalog", app);
    manager.restoreProjectState(null, app, { keepChoices: ["catalog"] });
    assert.equal(mounts, 1);
    assert.deepEqual(activeIds(manager), ["layer-control", "catalog"]);
  });

  it("mounts it again on a new map", () => {
    const manager = new PluginManager();
    let mounts = 0;
    manager.register(testPlugin({ id: "catalog", activate: () => void (mounts += 1) }));
    manager.restoreProjectState(listing(), app);
    manager.activate("catalog", app);
    manager.restoreProjectState(listing(), app, { mapReplaced: true, keepChoices: ["catalog"] });
    assert.equal(mounts, 2);
    assert.deepEqual(activeIds(manager), ["catalog"]);
  });

  it("leaves a plugin off that was switched off, also a default one", () => {
    for (const state of [null, listing("layer-control")]) {
      const manager = new PluginManager();
      manager.register(testPlugin({ id: "layer-control", activeByDefault: true }));
      manager.toggle("layer-control", app);
      manager.restoreProjectState(state, app, { keepChoices: ["layer-control"] });
      assert.deepEqual(activeIds(manager), []);
    }
  });

  it("keeps the project's entry for one that a policy disabled since", () => {
    const manager = new PluginManager();
    manager.register(testPlugin({ id: "catalog" }));
    manager.activate("catalog", app);
    manager.setDisabledPlugins(["catalog"], app);
    manager.restoreProjectState(listing("catalog"), app, { keepChoices: ["catalog"] });
    assert.equal(manager.isActive("catalog"), false);
    assert.deepEqual(activeIds(manager), ["catalog"]);
  });

  it("keeps its panel open and puts the panels of restored plugins in the rail", () => {
    const host = { registerRightPanel, openRightPanel, collapseRightPanel };
    const withPanel = (id: string) =>
      testPlugin({
        id,
        activate: (api) => {
          api.registerRightPanel?.({ id: `${id}-panel`, title: id, render: () => {} });
          api.openRightPanel?.(`${id}-panel`);
        },
      });
    for (const chosen of [true, false]) {
      __resetRightPanelRegistryForTests();
      const manager = new PluginManager();
      manager.register(withPanel("grid"));
      manager.register(withPanel("catalog"));
      const api = host as unknown as GeoLibreAppAPI;
      if (chosen) manager.activate("catalog", api);
      const state = chosen ? listing("grid") : listing("grid", "catalog");
      manager.restoreProjectState(state, api, { keepChoices: chosen ? ["catalog"] : [] });
      const { activeId, collapsed, visibleIds } = getRightPanelSnapshot();
      assert.deepEqual([activeId, collapsed], ["catalog-panel", !chosen]);
      assert.deepEqual([...visibleIds].toSorted(), ["catalog-panel", "grid-panel"]);
    }
    __resetRightPanelRegistryForTests();
  });

  it("lets the newest choice win its exclusive group", () => {
    const manager = new PluginManager();
    for (const id of ["project", "first", "second"])
      manager.register(testPlugin({ id, exclusiveGroup: "catalogs" }));
    manager.activate("first", app);
    manager.activate("second", app);
    manager.restoreProjectState(listing("project"), app, { keepChoices: ["first", "second"] });
    assert.deepEqual(activeIds(manager), ["second"]);
  });
});

describe("PluginManager toolbar menu scoping", () => {
  afterEach(() => __resetToolbarMenuRegistryForTests());

  it("tags registerToolbarMenu with the activating plugin's id", () => {
    const manager = new PluginManager();
    const seen: Array<string | undefined> = [];
    // The raw mock app handed to activate(); the manager scopes it internally
    // via scopeAppToPlugin before the plugin ever sees it.
    const mockApp = {
      registerToolbarMenu: (_menu: unknown, ownerPluginId?: string) => {
        seen.push(ownerPluginId);
        return () => undefined;
      },
    } as unknown as GeoLibreAppAPI;

    manager.register(
      testPlugin({
        id: "menu-plugin",
        // A plugin registers its menu with a single argument; the host injects
        // the owner id via the scoped app it was handed.
        activate: (api) =>
          void api.registerToolbarMenu?.({
            id: "menu-plugin-menu",
            label: "Workbench",
            items: [],
          }),
      }),
    );
    manager.activate("menu-plugin", mockApp);

    assert.deepEqual(seen, ["menu-plugin"]);
  });

  it("tags registerMenuContribution with the activating plugin's id and name", () => {
    const manager = new PluginManager();
    const seen: Array<[string | undefined, string | undefined]> = [];
    // Only the contribution registrar: a scope must still be built for it.
    const mockApp = {
      registerMenuContribution: (_c: unknown, ownerPluginId?: string, ownerName?: string) => {
        seen.push([ownerPluginId, ownerName]);
        return () => undefined;
      },
    } as unknown as GeoLibreAppAPI;

    manager.register(
      testPlugin({
        id: "contrib-plugin",
        name: "Contrib Plugin",
        activate: (api) =>
          void api.registerMenuContribution?.({
            id: "contrib-plugin-processing",
            menu: "processing",
            items: [],
          }),
      }),
    );
    manager.activate("contrib-plugin", mockApp);

    assert.deepEqual(seen, [["contrib-plugin", "Contrib Plugin"]]);
  });

  it("tags app.credentials calls with the calling plugin's id", () => {
    const manager = new PluginManager();
    const seen: Array<[string, string | undefined]> = [];
    // Only `credentials`: a scope must still be built when nothing else needs one.
    const mockApp = {
      credentials: {
        get: (name: string, ownerPluginId?: string) => {
          seen.push([`get:${name}`, ownerPluginId]);
          return "";
        },
        set: (name: string, _value: string, ownerPluginId?: string) => {
          seen.push([`set:${name}`, ownerPluginId]);
          return true;
        },
        location: () => "browser",
      },
    } as unknown as GeoLibreAppAPI;

    manager.register(
      testPlugin({
        id: "cred-plugin",
        activate: (api) => {
          api.credentials?.set("token", "x");
          api.credentials?.get("token");
        },
      }),
    );
    manager.activate("cred-plugin", mockApp);

    assert.deepEqual(seen, [
      ["set:token", "cred-plugin"],
      ["get:token", "cred-plugin"],
    ]);
  });

  it("binds app.readAllowedFile to the calling plugin's id", async () => {
    const manager = new PluginManager();
    const seen: Array<[string, string | undefined]> = [];
    // Only `readAllowedFile`: a scope must still be built when nothing else needs one.
    const mockApp = {
      readAllowedFile: (path: string, ownerPluginId?: string) => {
        seen.push([path, ownerPluginId]);
        return Promise.resolve("ok");
      },
    } as unknown as GeoLibreAppAPI;

    let read: Promise<string> | undefined;
    manager.register(
      testPlugin({
        id: "file-plugin",
        activate: (api) => {
          // A plugin passing a second argument cannot pick another allowlist.
          read = (api.readAllowedFile as (...args: string[]) => Promise<string>)(
            "/etc/geolibre/app.cfg",
            "other-plugin",
          );
        },
      }),
    );
    manager.activate("file-plugin", mockApp);

    assert.equal(await read, "ok");
    assert.deepEqual(seen, [["/etc/geolibre/app.cfg", "file-plugin"]]);
  });

  it("records the owner on the real registry when wired through activate", () => {
    // Guards the TypeScript-invisible contract between scopeAppToPlugin's cast
    // and the real registry's optional second parameter: drive the genuine
    // registerToolbarMenu (not a mock) through activate and assert the snapshot
    // carries the owner. Breaks if the registry ever drops the owner argument.
    const manager = new PluginManager();
    const realApp = { registerToolbarMenu } as unknown as GeoLibreAppAPI;

    manager.register(
      testPlugin({
        id: "real-menu-plugin",
        activate: (api) =>
          void api.registerToolbarMenu?.({
            id: "real-menu",
            label: "Workbench",
            items: [{ id: "open", label: "Open", onSelect: () => undefined }],
          }),
      }),
    );
    manager.activate("real-menu-plugin", realApp);

    const { entries } = getToolbarMenusSnapshot();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].menu.id, "real-menu");
    assert.equal(entries[0].ownerPluginId, "real-menu-plugin");
  });

  it("scopes a menu registered asynchronously after activate resolves", async () => {
    const manager = new PluginManager();
    const seen: Array<string | undefined> = [];
    const mockApp = {
      registerToolbarMenu: (_menu: unknown, ownerPluginId?: string) => {
        seen.push(ownerPluginId);
        return () => undefined;
      },
    } as unknown as GeoLibreAppAPI;

    let register: (() => void) | undefined;
    manager.register(
      testPlugin({
        id: "async-menu-plugin",
        activate: (api) => {
          // The plugin keeps the scoped app and registers its menu later, after
          // its activation has returned. The owner tag must still be applied.
          register = () =>
            api.registerToolbarMenu?.({
              id: "async-menu",
              label: "Late",
              items: [],
            });
          return Promise.resolve(true);
        },
      }),
    );
    manager.activate("async-menu-plugin", mockApp);
    await Promise.resolve();
    register?.();

    assert.deepEqual(seen, ["async-menu-plugin"]);
  });

  it("tags a menu (re)registered from applyProjectState, not just activate", () => {
    const manager = new PluginManager();
    const seen: Array<string | undefined> = [];
    const mockApp = {
      registerToolbarMenu: (_menu: unknown, ownerPluginId?: string) => {
        seen.push(ownerPluginId);
        return () => undefined;
      },
    } as unknown as GeoLibreAppAPI;

    manager.register(
      testPlugin({
        id: "settings-menu-plugin",
        // Plugins rebuild their menu as state changes; that can happen from
        // applyProjectState during a project load, not only from activate.
        applyProjectState: (api) =>
          void api.registerToolbarMenu?.({
            id: "settings-menu",
            label: "Workbench",
            items: [],
          }),
      }),
    );
    manager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: [],
        mapControlPositions: {},
        settings: { "settings-menu-plugin": {} },
      },
      mockApp,
    );

    assert.deepEqual(seen, ["settings-menu-plugin"]);
  });
});

describe("PluginManager panel auto-expand on restore", () => {
  // A control like the Basemaps panel: starts expanded and pops itself open
  // (with setTimeout(0), the way the real plugins do) when its plugin activates.
  function fakeControl() {
    return {
      collapsed: false,
      expand() {
        this.collapsed = false;
      },
      collapse() {
        this.collapsed = true;
      },
    };
  }

  function panelPlugin(id: string, control: ReturnType<typeof fakeControl>) {
    return testPlugin({
      id,
      activate: (api) => {
        api.addMapControl(control as never);
        setTimeout(() => control.expand(), 0);
      },
    });
  }

  // Drain several macrotask ticks: the re-collapse is double-deferred so it
  // lands after the plugin's own setTimeout(0) expand, and an async activation
  // adds another tick before its control even exists.
  async function flushTimers(times = 4) {
    for (let i = 0; i < times; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  it("keeps restored plugin panels collapsed", async () => {
    const manager = new PluginManager();
    const control = fakeControl();
    const addMapControl = () => true;
    const mockApp = { addMapControl } as unknown as GeoLibreAppAPI;
    manager.register(panelPlugin("basemaps", control));

    manager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: ["basemaps"],
        mapControlPositions: {},
        settings: {},
      },
      mockApp,
    );

    await flushTimers();
    assert.equal(
      control.collapsed,
      true,
      "a project restore must not leave plugin panels expanded over the map",
    );
  });

  it("keeps restored native right panels collapsed", async () => {
    const manager = new PluginManager();
    let collapsed = false;
    const mockApp = {
      registerRightPanel: () => () => undefined,
      openRightPanel: () => true,
      collapseRightPanel: () => {
        collapsed = true;
      },
    } as unknown as GeoLibreAppAPI;
    manager.register(
      testPlugin({
        id: "native-panel",
        activate: (api) => {
          api.registerRightPanel?.({
            id: "native-panel-content",
            title: "Native panel",
            render: () => undefined,
          });
          api.openRightPanel?.("native-panel-content");
        },
      }),
    );

    manager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: ["native-panel"],
        mapControlPositions: {},
        settings: {},
      },
      mockApp,
    );

    await flushTimers();
    assert.equal(collapsed, true, "a restored native right panel must remain collapsed");
  });

  /** Runs a callback as the listener of a DOM event of this type. */
  const during = (type: string, run: () => void) => {
    const scope = globalThis as { event?: unknown };
    scope.event = { type };
    try {
      run();
    } finally {
      delete scope.event;
    }
  };

  for (const mount of ["at once", "after its code has loaded"]) {
    it(`lets a plugin restored ${mount} open its right panel only on a click`, async () => {
      const manager = new PluginManager();
      let collapsed = true;
      let open = () => {};
      let load = () => {};
      const loaded = new Promise<void>((resolve) => {
        load = resolve;
      });
      const mockApp = {
        openRightPanel: () => {
          collapsed = false;
          return true;
        },
        collapseRightPanel: () => {
          collapsed = true;
        },
      } as unknown as GeoLibreAppAPI;
      const activate = (api: GeoLibreAppAPI) => {
        open = () => api.openRightPanel?.("grid-panel");
        open();
      };
      manager.register(
        testPlugin({
          id: "grid",
          activate: (api) => {
            if (mount === "at once") return activate(api);
            // Not returned: the manager cannot tell when the plugin is ready.
            void loaded.then(() => activate(api));
          },
        }),
      );
      // Opening a project is a click too.
      during("click", () => {
        manager.restoreProjectState(
          { manifestUrls: [], activePluginIds: ["grid"], mapControlPositions: {}, settings: {} },
          mockApp,
        );
        // Cached code can mount while that click is still being handled.
        open();
      });
      await flushTimers();
      load();
      await flushTimers();
      assert.equal(collapsed, true, "the restore itself must not leave the panel open");
      open();
      during("message", open);
      assert.equal(collapsed, true, "nor may the plugin open it by itself later");

      during("click", open);
      assert.equal(collapsed, false, "a click on its button must open the panel");
    });
  }

  it("takes the place of a chosen panel only on a click", () => {
    __resetRightPanelRegistryForTests();
    const manager = new PluginManager();
    const host = {
      registerRightPanel,
      openRightPanel,
      collapseRightPanel,
    } as unknown as GeoLibreAppAPI;
    let open = () => {};
    const opens = new Map<string, () => void>();
    const withPanel = (id: string) =>
      testPlugin({
        id,
        activate: (api) => {
          api.registerRightPanel?.({ id: `${id}-panel`, title: id, render: () => {} });
          open = () => api.openRightPanel?.(`${id}-panel`);
          opens.set(id, open);
          open();
        },
      });
    manager.register(withPanel("catalog"));
    manager.activate("catalog", host);
    manager.register(withPanel("late"));
    manager.register(withPanel("grid"));
    manager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: ["late", "grid"],
        mapControlPositions: {},
        settings: {},
      },
      host,
      { keepChoices: ["catalog"] },
    );
    open();
    assert.equal(getRightPanelSnapshot().activeId, "catalog-panel");
    during("click", open);
    assert.equal(getRightPanelSnapshot().activeId, "grid-panel");
    opens.get("late")?.();
    assert.equal(getRightPanelSnapshot().activeId, "grid-panel", "now that is the chosen one");
    assert.equal(getRightPanelSnapshot().collapsed, false);
    __resetRightPanelRegistryForTests();
  });

  it("deactivates an opted-in plugin when its native panel closes", async () => {
    const manager = new PluginManager();
    let registeredPanel = null as RightPanel | null;
    const mockApp = {
      registerRightPanel: (panel: NonNullable<typeof registeredPanel>) => {
        registeredPanel = panel;
        return () => undefined;
      },
      deactivatePlugin: (id: string) => manager.deactivate(id, mockApp as GeoLibreAppAPI),
    } as unknown as GeoLibreAppAPI;
    manager.register(
      testPlugin({
        id: "close-with-panel",
        activate: (api) => {
          api.registerRightPanel?.({
            id: "close-with-panel-content",
            title: "Close with panel",
            deactivatePluginOnClose: true,
            render: () => undefined,
          });
        },
      }),
    );

    manager.activate("close-with-panel", mockApp);
    assert.ok(registeredPanel);
    registeredPanel.onClose?.();
    await flushTimers(1);
    assert.equal(manager.isActive("close-with-panel"), true);
    registeredPanel.onExplicitClose?.();
    await flushTimers(1);
    assert.equal(manager.isActive("close-with-panel"), false);
  });

  it("deactivates an opted-in plugin when its panel close hook throws", async () => {
    const manager = new PluginManager();
    let registeredPanel = null as RightPanel | null;
    const mockApp = {
      registerRightPanel: (panel: NonNullable<typeof registeredPanel>) => {
        registeredPanel = panel;
        return () => undefined;
      },
      deactivatePlugin: (id: string) => manager.deactivate(id, mockApp as GeoLibreAppAPI),
    } as unknown as GeoLibreAppAPI;
    manager.register(
      testPlugin({
        id: "throwing-close-panel",
        activate: (api) => {
          api.registerRightPanel?.({
            id: "throwing-close-panel-content",
            title: "Throwing close panel",
            deactivatePluginOnClose: true,
            render: () => undefined,
            onExplicitClose: () => {
              throw new Error("close failed");
            },
          });
        },
      }),
    );

    manager.activate("throwing-close-panel", mockApp);
    assert.ok(registeredPanel);
    const panel = registeredPanel;
    assert.throws(() => panel.onExplicitClose?.(), /close failed/);
    await flushTimers(1);
    assert.equal(manager.isActive("throwing-close-panel"), false);
  });

  it("keeps a plugin re-activated after its own deactivate closed its panel", async () => {
    const manager = new PluginManager();
    let registeredPanel = null as RightPanel | null;
    const mockApp = {
      registerRightPanel: (panel: NonNullable<typeof registeredPanel>) => {
        registeredPanel = panel;
        return () => undefined;
      },
      deactivatePlugin: (id: string) => manager.deactivate(id, mockApp as GeoLibreAppAPI),
    } as unknown as GeoLibreAppAPI;
    manager.register(
      testPlugin({
        id: "swap-with-panel",
        activate: (api) => {
          api.registerRightPanel?.({
            id: "swap-with-panel-content",
            title: "Swap with panel",
            deactivatePluginOnClose: true,
            render: () => undefined,
          });
        },
        // Like the docked Web Services plugins: deactivate closes the panel.
        deactivate: () => registeredPanel?.onExplicitClose?.(),
      }),
    );

    manager.activate("swap-with-panel", mockApp);
    manager.deactivate("swap-with-panel", mockApp);
    // A renderer swap re-activates before the deferred deactivation runs.
    manager.activate("swap-with-panel", mockApp);
    await flushTimers(1);
    assert.equal(manager.isActive("swap-with-panel"), true);
  });

  it("leaves a plugin that persists its own collapsed state expanded", async () => {
    const manager = new PluginManager();
    const control = fakeControl();
    const addMapControl = () => true;
    const mockApp = { addMapControl } as unknown as GeoLibreAppAPI;
    // The Time Slider dock: its `collapsed` flag round-trips through the saved
    // project, so the restore sweep must not force it shut. Its collapsed style
    // is `display: none`, so collapsing it here hid the dock outright (#1346).
    manager.register({
      ...panelPlugin("time-slider", control),
      restoresPanelCollapseState: true,
    });

    manager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: ["time-slider"],
        mapControlPositions: {},
        settings: {},
      },
      mockApp,
    );

    await flushTimers();
    assert.equal(
      control.collapsed,
      false,
      "a plugin that restores its own collapsed state must keep the panel the project saved as open",
    );
  });

  it("collapses panels added by an async activation", async () => {
    const manager = new PluginManager();
    const control = fakeControl();
    const addMapControl = () => true;
    const mockApp = { addMapControl } as unknown as GeoLibreAppAPI;

    // A plugin mounted behind a dynamic import: it adds its control (and
    // auto-expands) only after activate()'s promise has begun resolving, so the
    // collapse must follow each control rather than fire once after the loop.
    manager.register(
      testPlugin({
        id: "async-basemaps",
        activate: (api) =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              api.addMapControl(control as never);
              setTimeout(() => control.expand(), 0);
              resolve();
            }, 0);
          }),
      }),
    );

    manager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: ["async-basemaps"],
        mapControlPositions: {},
        settings: {},
      },
      mockApp,
    );

    await flushTimers();
    assert.equal(
      control.collapsed,
      true,
      "a panel added by an async activation during restore must end collapsed",
    );
  });

  it("collapses a panel re-added when a restored position differs", async () => {
    const manager = new PluginManager();
    const control = fakeControl();
    let currentPosition = "top-right";
    const addMapControl = () => true;
    const mockApp = { addMapControl } as unknown as GeoLibreAppAPI;

    // A plugin whose saved position differs from the live one: restore calls
    // setMapControlPosition, which re-adds (and re-expands) the control. That
    // re-add must go through the restore collapse too, not just activate().
    manager.register(
      testPlugin({
        id: "positioned-plugin",
        activate: (api) => {
          api.addMapControl(control as never, "top-right" as never);
          setTimeout(() => control.expand(), 0);
        },
        getMapControlPosition: () => currentPosition as never,
        setMapControlPosition: (api, position) => {
          currentPosition = position;
          api.addMapControl(control as never, position);
          setTimeout(() => control.expand(), 0);
        },
      }),
    );

    manager.activate("positioned-plugin", mockApp);
    await flushTimers();

    manager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: ["positioned-plugin"],
        mapControlPositions: { "positioned-plugin": "bottom-left" as never },
        settings: {},
      },
      mockApp,
    );

    await flushTimers();
    assert.equal(
      control.collapsed,
      true,
      "a panel re-added by a position change during restore must stay collapsed",
    );
  });

  it("still expands the panel on a user activation", async () => {
    const manager = new PluginManager();
    const control = fakeControl();
    // Start collapsed so the assertion only passes if activate() really expands.
    control.collapsed = true;
    const addMapControl = () => true;
    const mockApp = { addMapControl } as unknown as GeoLibreAppAPI;
    manager.register(panelPlugin("basemaps", control));

    manager.activate("basemaps", mockApp);

    await flushTimers();
    assert.equal(
      control.collapsed,
      false,
      "activating a plugin from the menu should still open its panel",
    );
  });
});

describe("PluginManager markDefaultActive", () => {
  it("activates a marked plugin on restore with no saved state", () => {
    const manager = new PluginManager();
    const activated: string[] = [];
    manager.register(
      testPlugin({
        id: "bundled-drop-in",
        activate: () => {
          activated.push("bundled-drop-in");
        },
      }),
    );
    manager.markDefaultActive("bundled-drop-in");

    // Marking must NOT activate immediately: unlike built-in activeByDefault
    // plugins (whose startup side effects are applied idempotently elsewhere),
    // a drop-in needs its activate(app) called by the restore pass.
    assert.equal(manager.isActive("bundled-drop-in"), false);
    assert.deepEqual(activated, []);

    manager.restoreProjectState(null, app);
    assert.equal(manager.isActive("bundled-drop-in"), true);
    assert.deepEqual(activated, ["bundled-drop-in"]);
  });

  it("is overridden by saved state that omits the plugin", () => {
    const manager = new PluginManager();
    const activated: string[] = [];
    manager.register(
      testPlugin({
        id: "bundled-drop-in",
        activate: () => {
          activated.push("bundled-drop-in");
        },
      }),
    );
    manager.markDefaultActive("bundled-drop-in");

    manager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: [],
        mapControlPositions: {},
        settings: {},
      },
      app,
    );
    assert.equal(manager.isActive("bundled-drop-in"), false);
    assert.deepEqual(activated, []);
  });

  it("ignores unregistered ids", () => {
    const manager = new PluginManager();
    manager.markDefaultActive("never-registered");
    manager.restoreProjectState(null, app);
    assert.equal(manager.isActive("never-registered"), false);
  });

  it("is cleared when the plugin is unregistered", () => {
    const manager = new PluginManager();
    manager.register(testPlugin({ id: "bundled-drop-in" }));
    manager.markDefaultActive("bundled-drop-in");
    manager.unregister("bundled-drop-in", app);

    manager.restoreProjectState(null, app);
    assert.equal(manager.isActive("bundled-drop-in"), false);
  });
});

describe("PluginManager plugin coordination", () => {
  it("applies a state patch to one registered plugin", () => {
    const manager = new PluginManager();
    const states: unknown[] = [];
    manager.register(
      testPlugin({
        id: "target",
        applyProjectState: (_app, state) => {
          states.push(state);
        },
      }),
    );

    assert.equal(manager.applyPluginState("target", app, { visible: true }), true);
    assert.deepEqual(states, [{ visible: true }]);
    assert.equal(manager.applyPluginState("missing", app, {}), false);
  });

  it("clears project-data state on a load that does not carry it, when opted in", () => {
    const manager = new PluginManager();
    const data: unknown[] = [];
    const preference: unknown[] = [];
    manager.register(
      testPlugin({
        id: "data",
        clearsStateOnProjectLoad: true,
        applyProjectState: (_app, state) => {
          data.push(state);
        },
      }),
    );
    manager.register(
      testPlugin({
        id: "preference",
        applyProjectState: (_app, state) => {
          preference.push(state);
        },
      }),
    );
    const empty = { manifestUrls: [], activePluginIds: [], mapControlPositions: {}, settings: {} };
    manager.restoreProjectState(
      { ...empty, settings: { data: { labels: 1 }, preference: { on: true } } },
      app,
    );
    // A second project with neither setting: only the opted-in plugin is reset.
    manager.restoreProjectState(empty, app);
    assert.deepEqual(data, [{ labels: 1 }, undefined]);
    assert.deepEqual(preference, [{ on: true }]);
  });

  it("keeps a session-scoped plugin active through project loads and map swaps", () => {
    const manager = new PluginManager();
    const calls: string[] = [];
    let renderer: "maplibre" | "cesium" | "mapbox" = "maplibre";
    const api = { getMapRenderer: () => renderer } as GeoLibreAppAPI;
    manager.register(
      testPlugin({
        id: "browser",
        sessionScoped: true,
        engines: ["maplibre", "cesium"],
        activate: () => {
          calls.push("activate:browser");
        },
        deactivate: () => {
          calls.push("deactivate:browser");
        },
      }),
    );
    manager.register(
      testPlugin({
        id: "project-tool",
        deactivate: () => {
          calls.push("deactivate:project-tool");
        },
      }),
    );
    const empty = { manifestUrls: [], activePluginIds: [], mapControlPositions: {}, settings: {} };
    manager.restoreProjectState(empty, api);
    manager.activate("browser", api);
    manager.activate("project-tool", api);
    calls.length = 0;

    // A project that lists neither plugin closes only the project's one.
    manager.restoreProjectState(empty, api);
    assert.equal(manager.isActive("browser"), true);
    assert.equal(manager.isActive("project-tool"), false);
    // A replaced map on a supported renderer leaves it running too.
    renderer = "cesium";
    manager.restoreProjectState(empty, api, { mapReplaced: true });
    assert.equal(manager.isActive("browser"), true);
    assert.deepEqual(calls, ["deactivate:project-tool"]);
    // One it does not support still tears it down.
    renderer = "mapbox";
    manager.restoreProjectState(empty, api, { mapReplaced: true });
    assert.equal(manager.isActive("browser"), false);
  });

  it("leaves a session-scoped plugin out of the saved active plugins", () => {
    const manager = new PluginManager();
    manager.register(testPlugin({ id: "browser", sessionScoped: true }));
    manager.register(testPlugin({ id: "project-tool" }));
    manager.activate("browser", app);
    manager.activate("project-tool", app);
    assert.deepEqual(manager.getProjectState().activePluginIds, ["project-tool"]);
  });

  it("prevents recursive activation across coordinating plugins", async () => {
    const manager = new PluginManager();
    let firstCalls = 0;
    let secondCalls = 0;
    const coordinatingApp = {
      ...app,
      activatePlugin: async (id: string) => Boolean(await manager.activate(id, coordinatingApp)),
    } as GeoLibreAppAPI;
    manager.register(
      testPlugin({
        id: "first",
        activate: (scopedApp) => {
          firstCalls += 1;
          scopedApp.activatePlugin?.("second");
        },
      }),
    );
    manager.register(
      testPlugin({
        id: "second",
        activate: (scopedApp) => {
          secondCalls += 1;
          scopedApp.activatePlugin?.("first");
        },
      }),
    );

    await manager.activate("first", coordinatingApp);
    assert.equal(firstCalls, 1);
    assert.equal(secondCalls, 1);
    assert.equal(manager.isActive("first"), true);
    assert.equal(manager.isActive("second"), true);
  });

  it("lets one plugin deactivate another but never itself", () => {
    const manager = new PluginManager();
    const coordinatingApp = {
      ...app,
      deactivatePlugin: (id: string) => {
        manager.deactivate(id, coordinatingApp);
        return !manager.isActive(id);
      },
    } as GeoLibreAppAPI;
    let closer = null as GeoLibreAppAPI | null;
    manager.register(
      testPlugin({
        id: "closer",
        activate: (scopedApp) => {
          closer = scopedApp;
        },
      }),
    );
    manager.register(testPlugin({ id: "dock" }));

    manager.activate("dock", coordinatingApp);
    manager.activate("closer", coordinatingApp);
    assert.ok(closer);

    // Deactivating itself is refused, so the plugin that is still running is
    // never unmounted from inside its own call.
    assert.equal(closer!.deactivatePlugin?.("closer"), false);
    assert.equal(manager.isActive("closer"), true);

    assert.equal(closer!.deactivatePlugin?.("dock"), true);
    assert.equal(manager.isActive("dock"), false);
  });
});

describe("PluginManager renderer compatibility", () => {
  it("rejects unsupported activation, state changes, and URL callbacks", async () => {
    const manager = new PluginManager();
    let calls = 0;
    manager.register(
      testPlugin({
        activate: () => {
          calls++;
        },
        applyProjectState: () => {
          calls++;
        },
        urlParameterNames: ["dataset"],
        handleUrlParameters: () => {
          calls++;
        },
      }),
    );
    const globe = { getMapRenderer: () => "cesium" } as GeoLibreAppAPI;
    assert.equal(manager.activate("url-loader", globe), false);
    assert.equal(manager.applyPluginState("url-loader", globe, {}), false);
    await manager.handleUrlParameters(new URLSearchParams("dataset=places"), globe);
    assert.equal(calls, 0);
  });

  it("blocks late control registration after changing to an unsupported renderer", () => {
    const manager = new PluginManager();
    let renderer: "maplibre" | "cesium" = "maplibre";
    let mounted = 0;
    let scoped: GeoLibreAppAPI | undefined;
    const api = {
      getMapRenderer: () => renderer,
      addMapControl: () => {
        mounted++;
        return true;
      },
    } as unknown as GeoLibreAppAPI;
    manager.register(
      testPlugin({
        activate: (value) => {
          scoped = value;
        },
      }),
    );
    manager.activate("url-loader", api);
    renderer = "cesium";
    assert.equal(scoped!.addMapControl({ onAdd: () => null as never, onRemove: () => {} }), false);
    assert.equal(mounted, 0);
  });

  it("suspends unsupported plugins without losing their saved activation or settings", () => {
    const manager = new PluginManager();
    let renderer: "maplibre" | "cesium" = "maplibre";
    let active = 0;
    let stopped = 0;
    let settings: unknown = { value: 1 };
    manager.register(
      testPlugin({
        activate: () => {
          active++;
        },
        deactivate: () => {
          stopped++;
        },
        getProjectState: () => settings,
        applyProjectState: (_app, value) => {
          settings = value;
        },
      }),
    );
    const api = { getMapRenderer: () => renderer } as GeoLibreAppAPI;
    const state = {
      manifestUrls: [],
      activePluginIds: ["url-loader"],
      mapControlPositions: {},
      settings: { "url-loader": { value: 42 } },
    };
    manager.restoreProjectState(state, api);
    renderer = "cesium";
    manager.restoreProjectState(state, api);
    assert.equal(manager.isActive("url-loader"), false);
    assert.equal(stopped, 1);
    assert.deepEqual(manager.getProjectState(), state);
    renderer = "maplibre";
    manager.restoreProjectState(manager.getProjectState(), api);
    assert.equal(manager.isActive("url-loader"), true);
    assert.equal(active, 2);
    assert.deepEqual(settings, { value: 42 });
  });

  it("remounts a compatible plugin once on renderer replacement", () => {
    const manager = new PluginManager();
    let renderer: "maplibre" | "cesium" = "maplibre";
    let mounts = 0;
    manager.register(
      testPlugin({
        engines: ["maplibre", "cesium"],
        activate: () => {
          mounts++;
        },
      }),
    );
    const api = { getMapRenderer: () => renderer } as GeoLibreAppAPI;
    const state = {
      manifestUrls: [],
      activePluginIds: ["url-loader"],
      mapControlPositions: {},
      settings: {},
    };
    manager.restoreProjectState(state, api);
    renderer = "cesium";
    manager.restoreProjectState(state, api);
    manager.restoreProjectState(state, api);
    assert.equal(mounts, 2);
  });
  it("blocks UI registration from a retained state scope once the plugin deactivates", () => {
    const manager = new PluginManager();
    let scoped: GeoLibreAppAPI | undefined;
    let registered = 0;
    const api = {
      getMapRenderer: () => "maplibre",
      addMapControl: () => {
        registered++;
        return true;
      },
      registerToolbarMenu: () => {
        registered++;
        return () => undefined;
      },
      registerRightPanel: () => {
        registered++;
        return () => undefined;
      },
    } as unknown as GeoLibreAppAPI;
    manager.register(
      testPlugin({
        applyProjectState: (value) => {
          scoped = value;
        },
      }),
    );
    manager.activate("url-loader", api);
    manager.applyPluginState("url-loader", api, {});
    const control = { onAdd: () => null as never, onRemove: () => {} };
    assert.equal(scoped!.addMapControl(control), true);
    manager.deactivate("url-loader", api);
    assert.equal(scoped!.addMapControl(control), false);
    scoped!.registerToolbarMenu?.({ id: "stale", label: "Stale", items: [] });
    scoped!.registerRightPanel?.({ id: "stale-panel", title: "Stale", render: () => undefined });
    assert.equal(registered, 1);
  });
  it("lets an inactive plugin mount restored panels after an async import", async () => {
    // The Components legend/colorbar/HTML panels restore from saved settings
    // without activating the plugin, and mount only once a dynamic import
    // resolves, so the restore scope must outlive the synchronous turn.
    const manager = new PluginManager();
    let scoped: GeoLibreAppAPI | undefined;
    let mounted = 0;
    manager.register(
      testPlugin({
        restoresPanelCollapseState: true,
        applyProjectState: (value) => {
          scoped = value;
        },
      }),
    );
    const api = {
      getMapRenderer: () => "maplibre",
      addMapControl: () => {
        mounted++;
        return true;
      },
    } as unknown as GeoLibreAppAPI;
    const state = {
      manifestUrls: [],
      activePluginIds: [],
      mapControlPositions: {},
      settings: { "url-loader": { legend: {} } },
    };
    manager.restoreProjectState(state, api);
    await Promise.resolve();
    await Promise.resolve();
    const control = { onAdd: () => null as never, onRemove: () => {} };
    assert.equal(scoped!.addMapControl(control), true);
    assert.equal(mounted, 1);
  });
  it("rejects restored panels after a renderer handoff or re-registration", async () => {
    const manager = new PluginManager();
    const scopes: GeoLibreAppAPI[] = [];
    let renderer: "maplibre" | "cesium" = "maplibre";
    manager.register(
      testPlugin({
        engines: ["maplibre", "cesium"],
        applyProjectState: (value) => {
          scopes.push(value);
        },
      }),
    );
    const api = {
      getMapRenderer: () => renderer,
      addMapControl: () => true,
    } as unknown as GeoLibreAppAPI;
    const state = {
      manifestUrls: [],
      activePluginIds: [],
      mapControlPositions: {},
      settings: { "url-loader": { legend: {} } },
    };
    const control = { onAdd: () => null as never, onRemove: () => {} };
    manager.restoreProjectState(state, api);
    await Promise.resolve();
    renderer = "cesium";
    assert.equal(scopes[0].addMapControl(control), false);
    renderer = "maplibre";
    manager.restoreProjectState(state, api);
    await Promise.resolve();
    manager.register(testPlugin({ engines: ["maplibre", "cesium"] }));
    assert.equal(scopes[1].addMapControl(control), false);
  });
  it("rejects restored panels once a later restore supersedes the scope", async () => {
    const manager = new PluginManager();
    const scopes: GeoLibreAppAPI[] = [];
    let mounted = 0;
    manager.register(
      testPlugin({
        applyProjectState: (value) => {
          scopes.push(value);
        },
      }),
    );
    const api = {
      getMapRenderer: () => "maplibre",
      addMapControl: () => {
        mounted++;
        return true;
      },
    } as unknown as GeoLibreAppAPI;
    const state = {
      manifestUrls: [],
      activePluginIds: [],
      mapControlPositions: {},
      settings: { "url-loader": { legend: {} } },
    };
    manager.restoreProjectState(state, api);
    manager.restoreProjectState(state, api);
    await Promise.resolve();
    const control = { onAdd: () => null as never, onRemove: () => {} };
    assert.equal(scopes[0].addMapControl(control), false);
    assert.equal(scopes[1].addMapControl(control), true);
    assert.equal(mounted, 1);
  });
  it("rejects controls from an activation replaced by a renderer switch", () => {
    const manager = new PluginManager();
    let renderer: "maplibre" | "cesium" = "maplibre";
    const scopes: GeoLibreAppAPI[] = [];
    let mounted = 0;
    manager.register(
      testPlugin({
        engines: ["maplibre", "cesium"],
        activate: (api) => {
          scopes.push(api);
        },
      }),
    );
    const api = {
      getMapRenderer: () => renderer,
      addMapControl: () => {
        mounted++;
        return true;
      },
    } as unknown as GeoLibreAppAPI;
    const state = {
      manifestUrls: [],
      activePluginIds: ["url-loader"],
      mapControlPositions: {},
      settings: {},
    };
    manager.restoreProjectState(state, api);
    renderer = "cesium";
    manager.restoreProjectState(state, api);
    const control = { onAdd: () => null as never, onRemove: () => {} };
    assert.equal(scopes[0].addMapControl(control), false);
    assert.equal(scopes[1].addMapControl(control), true);
    assert.equal(mounted, 1);
  });
});

describe("PluginManager getProjectState fallback", () => {
  const restored = {
    manifestUrls: [],
    activePluginIds: [],
    mapControlPositions: { broken: "top-left" as const },
    settings: { broken: { step: 1 } },
  };
  const brokenPlugin = () =>
    testPlugin({
      id: "broken",
      getProjectState: () => {
        throw new Error("control is gone");
      },
    });

  it("keeps a failing plugin's restored entry by default", () => {
    const manager = new PluginManager();
    manager.register(brokenPlugin());
    manager.restoreProjectState(restored, app);

    const state = manager.getProjectState();
    assert.deepEqual(state.settings.broken, { step: 1 });
    assert.equal(state.mapControlPositions.broken, "top-left");
  });

  it("takes a failing plugin's entry from a newer stored snapshot when given one", () => {
    const manager = new PluginManager();
    manager.register(brokenPlugin());
    manager.restoreProjectState(restored, app);

    const state = manager.getProjectState({
      ...restored,
      mapControlPositions: { broken: "bottom-right" },
      settings: { broken: { step: 7 } },
    });
    assert.deepEqual(state.settings.broken, { step: 7 });
    assert.equal(state.mapControlPositions.broken, "bottom-right");
  });

  it("keeps a live control position read before the state accessor threw", () => {
    const manager = new PluginManager();
    manager.register({ ...brokenPlugin(), getMapControlPosition: () => "top-right" });
    manager.restoreProjectState(restored, app);

    const state = manager.getProjectState();
    assert.equal(state.mapControlPositions.broken, "top-right");
    assert.deepEqual(state.settings.broken, { step: 1 });
  });
});

describe("PluginManager restore onto a replaced map", () => {
  it("reactivates active plugins when the map was replaced on the same renderer", () => {
    const manager = new PluginManager();
    const calls: string[] = [];
    manager.register(
      testPlugin({
        id: "dock",
        activate: () => {
          calls.push("activate");
        },
        deactivate: () => {
          calls.push("deactivate");
        },
      }),
    );
    const state = {
      manifestUrls: [],
      activePluginIds: ["dock"],
      mapControlPositions: {},
      settings: {},
    };
    manager.restoreProjectState(state, app);
    manager.restoreProjectState(state, app);
    assert.deepEqual(calls, ["activate"]);

    manager.restoreProjectState(state, app, { mapReplaced: true });
    assert.deepEqual(calls, ["activate", "deactivate", "activate"]);
    assert.equal(manager.isActive("dock"), true);
  });

  it("isolates throwing plugins during restoreProjectState and still notifies subscribers", () => {
    const manager = new PluginManager();
    const restored: string[] = [];
    let notifications = 0;
    manager.subscribe(() => {
      notifications += 1;
    });
    manager.register(
      testPlugin({
        id: "throws-restore",
        applyProjectState: () => {
          throw new Error("bad state");
        },
        activate: () => {
          throw new Error("bad activate");
        },
      }),
    );
    manager.register(
      testPlugin({
        id: "healthy",
        applyProjectState: () => {
          restored.push("state:healthy");
        },
        activate: () => {
          restored.push("activate:healthy");
        },
      }),
    );
    notifications = 0;
    manager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: ["throws-restore", "healthy"],
        mapControlPositions: {},
        settings: { "throws-restore": { a: 1 }, healthy: { b: 2 } },
      },
      app,
    );
    assert.deepEqual(restored, ["state:healthy", "activate:healthy"]);
    assert.equal(manager.isActive("throws-restore"), false);
    assert.equal(manager.isActive("healthy"), true);
    assert.ok(notifications > 0);
  });

  it("releases owned toolbar menus, right panels, and floating panels on deactivate", () => {
    __resetToolbarMenuRegistryForTests();
    __resetRightPanelRegistryForTests();
    __resetFloatingPanelRegistryForTests();
    try {
      const manager = new PluginManager();
      const hostApp = {
        registerToolbarMenu,
        registerRightPanel,
        registerFloatingPanel,
      } as unknown as GeoLibreAppAPI;
      manager.register(
        testPlugin({
          id: "leaky-ui",
          activate: (api) => {
            api.registerToolbarMenu?.({ id: "leaky-menu", label: "Leaky", items: [] });
            api.registerRightPanel?.({
              id: "leaky-right",
              title: "Leaky Right",
              render: () => undefined,
            });
            api.registerFloatingPanel?.({
              id: "leaky-float",
              title: "Leaky Float",
              render: () => undefined,
            });
          },
          // Deliberately forgets to clean up any of its UI registrations.
          deactivate: () => undefined,
        }),
      );
      manager.activate("leaky-ui", hostApp);
      assert.equal(getToolbarMenusSnapshot().entries.length, 1);
      assert.ok(getRightPanel("leaky-right"));
      assert.ok(getFloatingPanel("leaky-float"));

      manager.deactivate("leaky-ui", hostApp);
      assert.equal(getToolbarMenusSnapshot().entries.length, 0);
      assert.equal(getRightPanel("leaky-right"), undefined);
      assert.equal(getFloatingPanel("leaky-float"), undefined);
    } finally {
      __resetToolbarMenuRegistryForTests();
      __resetRightPanelRegistryForTests();
      __resetFloatingPanelRegistryForTests();
    }
  });
});

describe("PluginManager before-activate listeners", () => {
  it("runs them for a plugin a project restore activates, as for an interactive activation", () => {
    // The host loads a plugin's lazy stylesheet from this hook. A project
    // opened on an engine whose map is ready at once (the globe) activates its
    // plugins through the restore path, which used to skip it and left the
    // plugin's panel unstyled.
    const manager = new PluginManager();
    const order: string[] = [];
    manager.onBeforeActivate((id) => order.push(`before:${id}`));
    for (const id of ["restored", "clicked"]) {
      manager.register(testPlugin({ id, activate: () => void order.push(`activate:${id}`) }));
    }
    manager.restoreProjectState(
      { manifestUrls: [], activePluginIds: ["restored"], mapControlPositions: {}, settings: {} },
      app,
    );
    manager.activate("clicked", app);
    assert.deepEqual(order, [
      "before:restored",
      "activate:restored",
      "before:clicked",
      "activate:clicked",
    ]);
  });
});

describe("PluginManager setDeckLayers scoping", () => {
  type Props = { layers?: Array<{ id: string }> };
  class FakeOverlay {
    static current: FakeOverlay | undefined;
    props: Props = {};
    constructor() {
      FakeOverlay.current = this;
    }
    setProps(props: Props) {
      this.props = { ...this.props, ...props };
    }
  }
  // The host's setDeckLayers takes the owner id the manager's scope injects.
  const mockApp = {
    getDeckGL: () => Promise.resolve({ mapbox: { MapboxOverlay: FakeOverlay } }),
    getMap: () => ({}),
    addMapControl: () => true,
    removeMapControl: () => undefined,
    setDeckLayers: (layers: never, ownerPluginId?: string) => {
      if (ownerPluginId) setPluginDeckLayers(mockApp, ownerPluginId, layers);
    },
  } as unknown as GeoLibreAppAPI;
  const layer = (id: string) => ({ id }) as never;
  const drawn = () => FakeOverlay.current?.props.layers?.map((l) => l.id);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("scopes plugin layers by id and clears them on deactivate", async () => {
    await ensureSharedDeckOverlay(mockApp);
    // Keep the overlay mounted so layer changes are observable.
    setSharedDeckLayers("deckviz", [layer("host")]);
    const manager = new PluginManager();
    const apis: Record<string, GeoLibreAppAPI> = {};
    for (const id of ["deck-a", "deck-b"]) {
      manager.register(testPlugin({ id, activate: (api) => void (apis[id] = api) }));
      manager.activate(id, mockApp);
    }
    apis["deck-a"].setDeckLayers?.([layer("a1")]);
    apis["deck-b"].setDeckLayers?.([layer("b1")]);
    await settle();
    assert.deepEqual(drawn(), ["host", "a1", "b1"]);

    apis["deck-a"].setDeckLayers?.([layer("a2")]);
    assert.deepEqual(drawn(), ["host", "a2", "b1"], "a plugin replaces only its own layers");

    manager.deactivate("deck-a", mockApp);
    assert.deepEqual(drawn(), ["host", "b1"], "deactivation clears the plugin's layers");

    // A late call from the deactivated plugin (a timer, a pending promise) is ignored.
    apis["deck-a"].setDeckLayers?.([layer("late")]);
    assert.deepEqual(drawn(), ["host", "b1"]);

    manager.deactivate("deck-b", mockApp);
    setSharedDeckLayers("deckviz", []);
    assert.deepEqual(drawn(), []);
  });

  it("does not offer setDeckLayers where the host has none", () => {
    const manager = new PluginManager();
    let seen: GeoLibreAppAPI | undefined;
    manager.register(testPlugin({ id: "no-deck", activate: (api) => void (seen = api) }));
    manager.activate("no-deck", {} as GeoLibreAppAPI);
    assert.equal(seen?.setDeckLayers, undefined);
  });
});

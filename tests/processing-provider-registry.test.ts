import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { ProcessingToolProvider } from "@geolibre/core";
import {
  __resetProcessingProviderRegistryForTests,
  getProcessingProvider,
  getProcessingProvidersSnapshot,
  getProviderTool,
  listProcessingProviders,
  listProviderTools,
  providerToolKey,
  registerProcessingProvider,
  subscribeProcessingProviders,
  unregisterProcessingProvider,
  unregisterProcessingProvidersByOwner,
} from "../packages/plugins/src/processing-provider-registry";
import { PluginManager } from "../packages/plugins/src/plugin-manager";
import type { GeoLibreAppAPI, GeoLibrePlugin } from "../packages/plugins/src/types";

function provider(id: string, toolIds: string[] = ["buffer"]): ProcessingToolProvider {
  return {
    id,
    name: id,
    version: "1.0.0",
    engine: { id: "test-engine" },
    tools: toolIds.map((toolId) => ({
      id: toolId,
      name: toolId,
      parameters: [],
      inputs: [],
      outputs: [],
      executionMode: "inline" as const,
    })),
    run: async () => {
      throw new Error("not used");
    },
  };
}

afterEach(() => {
  __resetProcessingProviderRegistryForTests();
});

describe("processing provider registry", () => {
  it("registers, lists, keys tools and notifies subscribers", () => {
    let notified = 0;
    const unsubscribe = subscribeProcessingProviders(() => {
      notified += 1;
    });
    const before = getProcessingProvidersSnapshot();
    const dispose = registerProcessingProvider(provider("a", ["buffer", "clip"]), "plugin-a");
    registerProcessingProvider(provider("b"));
    const after = getProcessingProvidersSnapshot();
    assert.notEqual(before, after);
    assert.equal(after.version, before.version + 2);
    assert.deepEqual(
      listProcessingProviders().map((entry) => [entry.provider.id, entry.ownerPluginId]),
      [
        ["a", "plugin-a"],
        ["b", undefined],
      ],
    );
    assert.deepEqual(
      listProviderTools().map((entry) => entry.key),
      ["a:buffer", "a:clip", "b:buffer"],
    );
    assert.equal(providerToolKey("a", "clip"), "a:clip");
    assert.equal(getProviderTool("a", "clip")?.tool.id, "clip");
    assert.equal(getProviderTool("a", "nope"), undefined);
    assert.equal(getProcessingProvider("b")?.name, "b");
    assert.equal(notified, 2);
    dispose();
    assert.equal(getProcessingProvider("a"), undefined);
    // Disposing twice, or after a replacement, is harmless.
    dispose();
    assert.equal(listProcessingProviders().length, 1);
    unsubscribe();
    unregisterProcessingProvider("b");
    assert.equal(notified, 3);
    assert.equal(listProcessingProviders().length, 0);
  });

  it("validates providers", () => {
    assert.throws(() => registerProcessingProvider(provider("bad id!")), /id/);
    assert.throws(
      () => registerProcessingProvider({ ...provider("x"), run: undefined as never }),
      /run/,
    );
    assert.throws(
      () => registerProcessingProvider({ ...provider("x"), engine: { id: "" } }),
      /engine/,
    );
    assert.throws(() => registerProcessingProvider(provider("x", ["dup", "dup"])), /dup/);
    assert.equal(listProcessingProviders().length, 0);
  });

  it("refuses a provider id owned by someone else, host ids included", () => {
    registerProcessingProvider(provider("host-vector")); // the host owns it
    assert.throws(
      () => registerProcessingProvider(provider("host-vector", ["hijack"]), "plugin-b"),
      /already registered by "the host"/,
    );
    assert.equal(getProcessingProvider("host-vector")?.tools[0].id, "buffer");
    registerProcessingProvider(provider("p"), "plugin-a");
    assert.throws(
      () => registerProcessingProvider(provider("p", ["other"]), "plugin-b"),
      /already registered by "plugin-a"/,
    );
    assert.equal(getProcessingProvider("p")?.tools[0].id, "buffer");
    assert.equal(
      listProcessingProviders().find((e) => e.provider.id === "p")?.ownerPluginId,
      "plugin-a",
    );
    // The same owner may replace its own registration.
    registerProcessingProvider(provider("p", ["other"]), "plugin-a");
    assert.equal(getProcessingProvider("p")?.tools[0].id, "other");
  });

  it("a disposer only removes its own registration, and owner removal is scoped", () => {
    const first = registerProcessingProvider(provider("p"), "plugin-a");
    const second = registerProcessingProvider(provider("p", ["other"]), "plugin-a"); // same owner replaces
    first(); // stale: must not remove the replacement
    assert.equal(getProcessingProvider("p")?.tools[0].id, "other");
    unregisterProcessingProvider("p", "plugin-b"); // wrong owner: no-op
    assert.ok(getProcessingProvider("p"));
    registerProcessingProvider(provider("q"), "plugin-a");
    unregisterProcessingProvidersByOwner("plugin-a");
    assert.equal(listProcessingProviders().length, 0);
    second(); // stale after owner removal: no throw, nothing to remove
  });
});

describe("PluginManager processing-provider ownership", () => {
  function testPlugin(patch: Partial<GeoLibrePlugin>): GeoLibrePlugin {
    return {
      id: "tools-plugin",
      name: "Tools",
      version: "0.1.0",
      activate: () => undefined,
      deactivate: () => undefined,
      ...patch,
    };
  }
  const host = {
    registerProcessingProvider: ((p: ProcessingToolProvider, owner?: string) =>
      registerProcessingProvider(p, owner)) as GeoLibreAppAPI["registerProcessingProvider"],
  } as unknown as GeoLibreAppAPI;

  it("injects the owner id and releases providers on deactivate", () => {
    const manager = new PluginManager();
    let scoped!: GeoLibreAppAPI;
    manager.register(
      testPlugin({
        activate: (api) => {
          scoped = api;
          api.registerProcessingProvider?.(provider("tools-plugin.qgis"));
        },
      }),
    );
    assert.equal(manager.activate("tools-plugin", host), true);
    assert.equal(listProcessingProviders()[0]?.ownerPluginId, "tools-plugin");
    manager.deactivate("tools-plugin", host);
    assert.equal(listProcessingProviders().length, 0);
    // A stale scope (plugin no longer active) registers nothing.
    const dispose = scoped.registerProcessingProvider!(provider("late"));
    assert.equal(listProcessingProviders().length, 0);
    dispose();
  });

  it("hands fetchSidecar to plugins bundled with the host only", async () => {
    const manager = new PluginManager();
    const hostWithSidecar = {
      ...host,
      fetchSidecar: async () => new Response(),
    } as unknown as GeoLibreAppAPI;
    let externalApi: GeoLibreAppAPI | undefined;
    manager.register(
      testPlugin({
        activate: (api) => {
          externalApi = api;
        },
      }),
    );
    assert.equal(manager.activate("tools-plugin", hostWithSidecar), true);
    assert.equal(externalApi?.fetchSidecar, undefined, "an external plugin gets no sidecar access");
    assert.equal(typeof externalApi?.registerProcessingProvider, "function");

    let bundledApi: GeoLibreAppAPI | undefined;
    const bundled = testPlugin({
      id: "bundled",
      activate: (api) => {
        bundledApi = api;
      },
    });
    manager.registerLazy({
      metadata: { id: "bundled", name: "Bundled", version: "0.1.0", category: "tools", hooks: [] },
      load: async () => bundled,
      peek: () => bundled,
    });
    assert.equal(await manager.activate("bundled", hostWithSidecar), true);
    assert.equal(typeof bundledApi?.fetchSidecar, "function", "a bundled plugin keeps it");
  });

  it("releases providers when activation throws", () => {
    const manager = new PluginManager();
    manager.register(
      testPlugin({
        activate: (api) => {
          api.registerProcessingProvider?.(provider("half-registered"));
          throw new Error("boom");
        },
      }),
    );
    assert.throws(() => manager.activate("tools-plugin", host), /boom/);
    assert.equal(listProcessingProviders().length, 0);
  });
});

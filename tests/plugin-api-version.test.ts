import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import { strToU8, zipSync } from "fflate";
import { setLocalizedErrorTranslator } from "../packages/plugins/src/localized-error";
import {
  MAX_PLUGIN_API_VERSION_LENGTH,
  PLUGIN_API_VERSION,
  PluginApiIncompatibleError,
  assertPluginApiCompatible,
  checkPluginApiCompatibility,
  formatPluginApiIncompatibility,
  isValidPluginApiVersionRange,
  resolveHostPluginApiVersion,
  satisfiesPluginApiVersion,
} from "../packages/plugins/src/plugin-api-version";
import { PluginManager } from "../packages/plugins/src/plugin-manager";
import type { GeoLibreAppAPI, GeoLibrePlugin } from "../packages/plugins/src/types";
import {
  bundleFromZipBytes,
  isExternalPluginManifest,
} from "../apps/geolibre-desktop/src/lib/plugin-archive-unpack";
import { fetchPluginRegistryShared } from "../apps/geolibre-desktop/src/lib/plugin-registry";
import { createSandboxedExternalPlugin } from "../apps/geolibre-desktop/src/lib/sandboxed-plugin-runtime";

function makeZip(files: Record<string, string>): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [name, contents] of Object.entries(files)) {
    entries[name] = strToU8(contents);
  }
  return zipSync(entries);
}

function makePlugin(patch: Partial<GeoLibrePlugin> = {}): GeoLibrePlugin {
  return {
    id: "api-test-plugin",
    name: "API Test Plugin",
    version: "1.0.0",
    activate: () => undefined,
    deactivate: () => undefined,
    ...patch,
  };
}

describe("PLUGIN_API_VERSION and SemVer range validation", () => {
  it("exports a valid SemVer canonical host API version and resolves host API version consistently", () => {
    assert.match(PLUGIN_API_VERSION, /^\d+\.\d+\.\d+$/);
    assert.equal(isValidPluginApiVersionRange(PLUGIN_API_VERSION), true);
    assert.equal(resolveHostPluginApiVersion(), PLUGIN_API_VERSION);
    assert.equal(resolveHostPluginApiVersion(null), PLUGIN_API_VERSION);
    assert.equal(resolveHostPluginApiVersion({}), PLUGIN_API_VERSION);
    assert.equal(resolveHostPluginApiVersion({ getPluginApiVersion: () => "2.3.0" }), "2.3.0");
    assert.equal(resolveHostPluginApiVersion("3.0.0"), "3.0.0");
  });

  it("accepts valid SemVer versions and range expressions", () => {
    const valid = [
      "1.0.0",
      "=1.0.0",
      "v1.0.0",
      "^1.0.0",
      "^0.2.3",
      "^0.0.3",
      "^1",
      "^1.2",
      "~1.2.3",
      "~1.2",
      "~1",
      ">=1.0.0",
      ">= 1.0.0",
      ">=1.0.0 <2.0.0",
      ">1.0.0 <=2.0.0",
      "1.x",
      "1.2.x",
      "1.*",
      "1.2.*",
      "1.X",
      "*",
      "x",
      "1.0.0 - 2.0.0",
      "1.0.0 - 2",
      "1.0.0 - 2.3",
      "^1.0.0 || ^2.0.0",
      ">=1.0.0 <1.5.0 || >=2.0.0 <3.0.0",
      "1.0.0-alpha.1",
      ">=1.0.0-beta.1 <2.0.0",
      "1.0.0+build.42",
    ];
    for (const range of valid) {
      assert.equal(isValidPluginApiVersionRange(range), true, `expected valid: ${range}`);
    }
  });

  it("rejects malformed, empty, whitespace-padded, non-string, or oversized declarations", () => {
    const invalid: unknown[] = [
      "",
      "   ",
      " ^1.0.0",
      "^1.0.0 ",
      "not-a-version",
      "1.0.0.0",
      "01.0.0",
      "1.02.0",
      "1.0.0-01",
      "1.0.0-",
      "1.0.0+",
      "*.1.0",
      "1.*.0",
      "1.x-alpha.1",
      "^",
      ">=",
      ">= >=1.0.0",
      "^1.0.0 ||",
      "|| ^1.0.0",
      "^1.0.0 || || ^2.0.0",
      "- 1.0.0",
      "1.0.0 -",
      "^1.0.0 - 2.0.0",
      "1.0.0 - ^2.0.0",
      "1.0.0 - - 2.0.0",
      "a".repeat(MAX_PLUGIN_API_VERSION_LENGTH + 1),
      100,
      null,
      undefined,
      {},
      ["^1.0.0"],
    ];
    for (const value of invalid) {
      assert.equal(
        isValidPluginApiVersionRange(value),
        false,
        `expected invalid: ${JSON.stringify(value)}`,
      );
    }
  });
});

describe("satisfiesPluginApiVersion", () => {
  it("treats omitted declarations as compatible for backwards compatibility", () => {
    assert.equal(satisfiesPluginApiVersion("1.0.0", undefined), true);
    assert.equal(satisfiesPluginApiVersion("2.5.0", undefined), true);
  });

  it("evaluates exact versions and wildcards", () => {
    assert.equal(satisfiesPluginApiVersion("1.0.0", "1.0.0"), true);
    assert.equal(satisfiesPluginApiVersion("1.0.1", "1.0.0"), false);
    assert.equal(satisfiesPluginApiVersion("1.0.0", "=1.0.0"), true);
    assert.equal(satisfiesPluginApiVersion("1.4.2", "1.x"), true);
    assert.equal(satisfiesPluginApiVersion("2.0.0", "1.x"), false);
    assert.equal(satisfiesPluginApiVersion("1.2.9", "1.2.*"), true);
    assert.equal(satisfiesPluginApiVersion("1.3.0", "1.2.*"), false);
    assert.equal(satisfiesPluginApiVersion("9.9.9", "*"), true);
  });

  it("evaluates caret ranges across major, 0.x, and 0.0.x rules", () => {
    assert.equal(satisfiesPluginApiVersion("1.0.0", "^1.0.0"), true);
    assert.equal(satisfiesPluginApiVersion("1.9.9", "^1.0.0"), true);
    assert.equal(satisfiesPluginApiVersion("2.0.0", "^1.0.0"), false);
    assert.equal(satisfiesPluginApiVersion("0.9.9", "^1.0.0"), false);

    assert.equal(satisfiesPluginApiVersion("0.2.3", "^0.2.3"), true);
    assert.equal(satisfiesPluginApiVersion("0.2.9", "^0.2.3"), true);
    assert.equal(satisfiesPluginApiVersion("0.3.0", "^0.2.3"), false);

    assert.equal(satisfiesPluginApiVersion("0.0.3", "^0.0.3"), true);
    assert.equal(satisfiesPluginApiVersion("0.0.4", "^0.0.3"), false);

    assert.equal(satisfiesPluginApiVersion("1.5.0", "^1"), true);
    assert.equal(satisfiesPluginApiVersion("0.5.0", "^0"), true);
    assert.equal(satisfiesPluginApiVersion("1.0.0", "^0"), false);
    assert.equal(satisfiesPluginApiVersion("0.0.5", "^0.0"), true);
    assert.equal(satisfiesPluginApiVersion("0.1.0", "^0.0"), false);
    assert.equal(satisfiesPluginApiVersion("0.0.0", "^*"), true);
  });

  it("evaluates tilde ranges", () => {
    assert.equal(satisfiesPluginApiVersion("1.2.3", "~1.2.3"), true);
    assert.equal(satisfiesPluginApiVersion("1.2.9", "~1.2.3"), true);
    assert.equal(satisfiesPluginApiVersion("1.3.0", "~1.2.3"), false);
    assert.equal(satisfiesPluginApiVersion("1.2.0", "~1.2.3"), false);
    assert.equal(satisfiesPluginApiVersion("1.9.0", "~1"), true);
    assert.equal(satisfiesPluginApiVersion("2.0.0", "~1"), false);
    assert.equal(satisfiesPluginApiVersion("0.0.0", "~*"), true);
  });

  it("evaluates comparators, AND sets, hyphen ranges, and OR sets", () => {
    assert.equal(satisfiesPluginApiVersion("1.0.0", ">=1.0.0 <2.0.0"), true);
    assert.equal(satisfiesPluginApiVersion("1.9.9", ">=1.0.0 <2.0.0"), true);
    assert.equal(satisfiesPluginApiVersion("2.0.0", ">=1.0.0 <2.0.0"), false);
    assert.equal(satisfiesPluginApiVersion("2.0.0", ">1 <3"), true);
    assert.equal(satisfiesPluginApiVersion("1.5.0", ">1 <3"), false);
    assert.equal(satisfiesPluginApiVersion("1.3.0", ">1.2 <=1.3"), true);
    assert.equal(satisfiesPluginApiVersion("1.4.0", ">1.2 <=1.3"), false);
    assert.equal(satisfiesPluginApiVersion("1.1.0", "<1.2"), true);
    assert.equal(satisfiesPluginApiVersion("1.2.0", "<1.2"), false);
    assert.equal(satisfiesPluginApiVersion("1.9.0", "<=1"), true);
    assert.equal(satisfiesPluginApiVersion("2.0.0", "<=1"), false);
    assert.equal(satisfiesPluginApiVersion("1.0.0", ">=*"), true);
    assert.equal(satisfiesPluginApiVersion("1.0.0", "<*"), false);

    assert.equal(satisfiesPluginApiVersion("1.5.0", "1.0.0 - 2.0.0"), true);
    assert.equal(satisfiesPluginApiVersion("2.0.0", "1.0.0 - 2.0.0"), true);
    assert.equal(satisfiesPluginApiVersion("2.0.1", "1.0.0 - 2.0.0"), false);
    assert.equal(satisfiesPluginApiVersion("2.9.9", "1.0.0 - 2"), true);
    assert.equal(satisfiesPluginApiVersion("3.0.0", "1.0.0 - 2"), false);
    assert.equal(satisfiesPluginApiVersion("2.3.9", "1.0.0 - 2.3"), true);
    assert.equal(satisfiesPluginApiVersion("2.4.0", "1.0.0 - 2.3"), false);
    assert.equal(satisfiesPluginApiVersion("5.0.0", "* - *"), true);

    assert.equal(satisfiesPluginApiVersion("2.1.0", "^1.0.0 || ^2.0.0"), true);
    assert.equal(satisfiesPluginApiVersion("3.0.0", "^1.0.0 || ^2.0.0"), false);
  });

  it("enforces SemVer prerelease precedence and comparator-set opt-in", () => {
    assert.equal(satisfiesPluginApiVersion("1.0.0-alpha.1", "^1.0.0"), false);
    assert.equal(satisfiesPluginApiVersion("2.0.0-alpha.1", "^1.0.0"), false);
    assert.equal(satisfiesPluginApiVersion("1.0.0-beta.2", ">=1.0.0-alpha.1 <2.0.0"), true);
    assert.equal(satisfiesPluginApiVersion("1.0.0-beta.10", ">1.0.0-beta.2 <2.0.0"), true);
    assert.equal(satisfiesPluginApiVersion("1.0.0-alpha.1", ">=1.0.0-beta.1 <2.0.0"), false);
    assert.equal(satisfiesPluginApiVersion("1.0.0-1", "<1.0.0-alpha"), true);
    assert.equal(satisfiesPluginApiVersion("1.0.0-alpha", "<1.0.0-alpha.1"), true);
    assert.equal(satisfiesPluginApiVersion("1.0.0", ">=1.0.0-alpha.1"), true);
    assert.equal(satisfiesPluginApiVersion("2.0.0-alpha.1", ">=1.0.0-alpha.1 <2.0.0"), false);
  });

  it("returns false for invalid host versions or invalid declared ranges", () => {
    assert.equal(satisfiesPluginApiVersion("not-semver", "^1.0.0"), false);
    assert.equal(satisfiesPluginApiVersion("1.0.0", "not-a-range"), false);
  });
});

describe("checkPluginApiCompatibility and PluginApiIncompatibleError", () => {
  afterEach(() => {
    setLocalizedErrorTranslator(null);
  });

  it("reports compatible, incompatible, and invalid declarations", () => {
    assert.deepEqual(checkPluginApiCompatibility({ pluginApiVersion: undefined }, "1.0.0"), {
      compatible: true,
      hostApiVersion: "1.0.0",
    });
    assert.deepEqual(checkPluginApiCompatibility({ pluginApiVersion: "^1.0.0" }, "1.2.0"), {
      compatible: true,
      hostApiVersion: "1.2.0",
      declaredApiVersion: "^1.0.0",
    });
    assert.deepEqual(checkPluginApiCompatibility({ pluginApiVersion: "^2.0.0" }, "1.0.0"), {
      compatible: false,
      reason: "incompatible",
      hostApiVersion: "1.0.0",
      declaredApiVersion: "^2.0.0",
    });
    assert.deepEqual(checkPluginApiCompatibility({ pluginApiVersion: "bogus" }, "1.0.0"), {
      compatible: false,
      reason: "invalid-declaration",
      hostApiVersion: "1.0.0",
      declaredApiVersion: "bogus",
    });
  });

  it("explains incompatibility with the plugin name and both versions and supports localization", () => {
    assert.throws(
      () =>
        assertPluginApiCompatible(
          { id: "future-tool", name: "Future Tool", pluginApiVersion: "^2.0.0" },
          "1.0.0",
        ),
      (error: unknown) => {
        assert.ok(error instanceof PluginApiIncompatibleError);
        assert.equal(error.pluginId, "future-tool");
        assert.equal(error.pluginName, "Future Tool");
        assert.equal(error.declaredApiVersion, "^2.0.0");
        assert.equal(error.hostApiVersion, "1.0.0");
        assert.equal(error.reason, "incompatible");
        assert.ok(error.message.includes("Future Tool"));
        assert.ok(error.message.includes("^2.0.0"));
        assert.ok(error.message.includes("1.0.0"));
        return true;
      },
    );

    setLocalizedErrorTranslator((key, _fallback, params) => {
      assert.equal(key, "managePlugins.apiIncompatible");
      return `LOCALIZED:${params?.name}:${params?.required}:${params?.host}`;
    });
    const formatted = formatPluginApiIncompatibility("Future Tool", "^2.0.0", "1.0.0");
    assert.equal(formatted, "LOCALIZED:Future Tool:^2.0.0:1.0.0");
  });
});

describe("PluginManager API compatibility checks before activation", () => {
  it("refuses activation of an incompatible plugin before calling activate or displacing siblings", () => {
    const manager = new PluginManager();
    const app = { getPluginApiVersion: () => "1.0.0" } as GeoLibreAppAPI;
    let compatibleActivated = 0;
    let compatibleDeactivated = 0;
    let incompatibleActivated = 0;

    manager.register(
      makePlugin({
        id: "compatible-sibling",
        name: "Compatible Sibling",
        exclusiveGroup: "tools",
        pluginApiVersion: "^1.0.0",
        activate: () => {
          compatibleActivated += 1;
        },
        deactivate: () => {
          compatibleDeactivated += 1;
        },
      }),
    );
    manager.register(
      makePlugin({
        id: "incompatible-sibling",
        name: "Incompatible Sibling",
        exclusiveGroup: "tools",
        pluginApiVersion: "^2.0.0",
        activate: () => {
          incompatibleActivated += 1;
        },
      }),
    );

    assert.equal(manager.activate("compatible-sibling", app), true);
    assert.equal(compatibleActivated, 1);

    assert.throws(
      () => manager.activate("incompatible-sibling", app),
      (error: unknown) => {
        assert.ok(error instanceof PluginApiIncompatibleError);
        assert.ok(error.message.includes("Incompatible Sibling"));
        assert.ok(error.message.includes("^2.0.0"));
        assert.ok(error.message.includes("1.0.0"));
        return true;
      },
    );

    assert.equal(incompatibleActivated, 0);
    assert.equal(manager.isActive("incompatible-sibling"), false);
    assert.equal(manager.isActive("compatible-sibling"), true);
    assert.equal(compatibleDeactivated, 0);
    assert.ok(
      manager.getLastActivationError("incompatible-sibling") instanceof PluginApiIncompatibleError,
    );
  });

  it("allows plugins without pluginApiVersion and honors custom host API versions", () => {
    const manager = new PluginManager();
    manager.register(makePlugin({ id: "legacy", name: "Legacy Plugin" }));
    manager.register(
      makePlugin({ id: "v2-only", name: "V2 Plugin", pluginApiVersion: ">=2.0.0 <3.0.0" }),
    );

    const v1App = { getPluginApiVersion: () => "1.0.0" } as GeoLibreAppAPI;
    const v2App = { getPluginApiVersion: () => "2.1.0" } as GeoLibreAppAPI;

    assert.equal(manager.activate("legacy", v1App), true);
    assert.throws(() => manager.activate("v2-only", v1App), PluginApiIncompatibleError);
    assert.equal(manager.activate("v2-only", v2App), true);
  });

  it("skips incompatible plugins cleanly during restoreProjectState, URL dispatch, and state updates", async () => {
    const manager = new PluginManager();
    const app = { getPluginApiVersion: () => "1.0.0" } as GeoLibreAppAPI;
    const reported: Array<{ id: string; error: unknown }> = [];
    manager.onActivationError((id, error) => reported.push({ id, error }));

    let activatedIncompatible = 0;
    let appliedStateIncompatible = 0;
    let setPositionIncompatible = 0;
    let handledUrlIncompatible = 0;
    let activatedCompatible = 0;

    manager.register(
      makePlugin({
        id: "ok-tool",
        name: "OK Tool",
        exclusiveGroup: "group-a",
        pluginApiVersion: "^1.0.0",
        activate: () => {
          activatedCompatible += 1;
        },
      }),
    );
    manager.register(
      makePlugin({
        id: "bad-tool",
        name: "Bad Tool",
        exclusiveGroup: "group-a",
        pluginApiVersion: "^2.0.0",
        urlParameterNames: ["badParam"],
        activate: () => {
          activatedIncompatible += 1;
        },
        applyProjectState: () => {
          appliedStateIncompatible += 1;
        },
        setMapControlPosition: () => {
          setPositionIncompatible += 1;
        },
        handleUrlParameters: () => {
          handledUrlIncompatible += 1;
        },
      }),
    );

    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
      manager.restoreProjectState(
        {
          manifestUrls: [],
          activePluginIds: ["ok-tool", "bad-tool"],
          mapControlPositions: { "bad-tool": "bottom-left" },
          settings: { "bad-tool": { x: 1 } },
        },
        app,
      );
      await manager.handleUrlParameters(new URLSearchParams("badParam=1"), app);
    } finally {
      console.warn = originalWarn;
    }

    assert.equal(activatedCompatible, 1);
    assert.equal(manager.isActive("ok-tool"), true);
    assert.equal(activatedIncompatible, 0);
    assert.equal(appliedStateIncompatible, 0);
    assert.equal(setPositionIncompatible, 0);
    assert.equal(handledUrlIncompatible, 0);
    assert.equal(manager.isActive("bad-tool"), false);
    assert.equal(manager.applyPluginState("bad-tool", app, { x: 2 }), false);
    manager.setMapControlPosition("bad-tool", app, "top-right");
    assert.equal(setPositionIncompatible, 0);
    assert.equal(reported.length, 1);
    assert.equal(reported[0].id, "bad-tool");
    assert.ok(reported[0].error instanceof PluginApiIncompatibleError);

    // Saving on an older host preserves the API-incompatible plugin's active
    // status, position, and settings via deferredActive so a compatible host
    // can restore them later.
    const saved = manager.getProjectState();
    assert.deepEqual(saved.activePluginIds, ["ok-tool", "bad-tool"]);
    assert.equal(saved.mapControlPositions["bad-tool"], "bottom-left");
    assert.deepEqual(saved.settings["bad-tool"], { x: 1 });
  });
});

describe("external manifest validation and sandbox propagation", () => {
  const baseManifest = {
    id: "demo-plugin",
    name: "Demo Plugin",
    version: "1.0.0",
    entry: "dist/plugin.js",
  };

  it("accepts string pluginApiVersion in isExternalPluginManifest and rejects non-strings", async () => {
    assert.equal(isExternalPluginManifest(baseManifest), true);
    assert.equal(
      isExternalPluginManifest({ ...baseManifest, pluginApiVersion: "^1.0.0 || ^2.0.0" }),
      true,
    );
    // Malformed strings are accepted structurally so assertPluginApiCompatible
    // can surface the localized apiVersionInvalid error naming the plugin.
    assert.equal(isExternalPluginManifest({ ...baseManifest, pluginApiVersion: "invalid" }), true);
    assert.equal(isExternalPluginManifest({ ...baseManifest, pluginApiVersion: 123 }), false);
    assert.equal(isExternalPluginManifest({ ...baseManifest, pluginApiVersion: null }), false);

    const validZip = makeZip({
      "plugin.json": JSON.stringify({ ...baseManifest, pluginApiVersion: "^1.0.0" }),
      "dist/plugin.js": "export default {};",
    });
    const bundle = await bundleFromZipBytes("demo.zip", validZip);
    assert.equal(bundle.manifest.pluginApiVersion, "^1.0.0");

    const malformedZip = makeZip({
      "plugin.json": JSON.stringify({ ...baseManifest, pluginApiVersion: "not-semver" }),
      "dist/plugin.js": "export default {};",
    });
    const malformedBundle = await bundleFromZipBytes("malformed.zip", malformedZip);
    assert.equal(malformedBundle.manifest.pluginApiVersion, "not-semver");
    assert.throws(
      () => assertPluginApiCompatible(malformedBundle.manifest, "1.0.0"),
      (error: unknown) => {
        assert.ok(error instanceof PluginApiIncompatibleError);
        assert.equal(error.reason, "invalid-declaration");
        assert.ok(error.message.includes("Demo Plugin"));
        assert.ok(error.message.includes("not-semver"));
        assert.ok(error.message.includes("1.0.0"));
        return true;
      },
    );

    const nonStringZip = makeZip({
      "plugin.json": JSON.stringify({ ...baseManifest, pluginApiVersion: 42 }),
      "dist/plugin.js": "export default {};",
    });
    await assert.rejects(bundleFromZipBytes("bad.zip", nonStringZip), /manifest is invalid/);
  });

  it("copies pluginApiVersion onto sandboxed external plugins", () => {
    const { plugin } = createSandboxedExternalPlugin({
      archiveName: "sandbox.zip",
      manifest: {
        ...baseManifest,
        pluginApiVersion: "^2.0.0",
        runtime: "worker",
        permissions: { capabilities: ["ui"] },
      },
      entrySource: "",
      styleSource: null,
    });
    assert.equal(plugin.pluginApiVersion, "^2.0.0");
  });
});

describe("external plugin loader and registry API compatibility", () => {
  type ExternalPlugins = typeof import("../apps/geolibre-desktop/src/lib/external-plugins");

  const MANIFEST_URL = "http://localhost:7788/api-compat-demo/plugin.json";
  const ENTRY_URL = "http://localhost:7788/api-compat-demo/entry.js";
  const originalFetch = globalThis.fetch;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  let externalPlugins: ExternalPlugins;
  let served = new Map<string, string>();
  let storage = new Map<string, string>();
  let manager: PluginManager;

  before(async () => {
    const globals = globalThis as Record<string, unknown>;
    globals.self = globalThis;
    globals.localStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
    };
    globals.document = { getElementById: () => null };
    class SourceBlob {
      readonly source: string;
      constructor(parts: string[]) {
        this.source = parts.join("");
      }
    }
    globals.Blob = SourceBlob;
    URL.createObjectURL = (blob: unknown) =>
      `data:text/javascript;base64,${Buffer.from((blob as SourceBlob).source).toString("base64")}`;
    URL.revokeObjectURL = () => undefined;

    externalPlugins = await import("../apps/geolibre-desktop/src/lib/external-plugins");
  });

  beforeEach(() => {
    storage = new Map();
    served = new Map();
    manager = new PluginManager();
    globalThis.fetch = ((input: unknown) => {
      const url = String(input).split("?")[0];
      const body = served.get(url);
      if (body === undefined) {
        return Promise.resolve(new Response("Not found", { status: 404 }));
      }
      return Promise.resolve(
        new Response(body, { status: 200, headers: { "Content-Type": "application/json" } }),
      );
    }) as typeof fetch;
  });

  afterEach(() => {
    externalPlugins.unloadRemovedUrlPlugins(manager, [], {} as GeoLibreAppAPI);
    globalThis.fetch = originalFetch;
    if (URL.createObjectURL !== originalCreateObjectURL) {
      // Keep the shim active for subsequent tests in this describe block,
      // restored only if needed by process exit.
    }
    void originalRevokeObjectURL;
  });

  it("refuses an incompatible external URL plugin before evaluating its entry code", async () => {
    const globals = globalThis as { __apiCompatEvaluated?: boolean };
    globals.__apiCompatEvaluated = false;

    served.set(
      MANIFEST_URL,
      JSON.stringify({
        id: "api-compat-demo",
        name: "API Compat Demo",
        version: "1.0.0",
        entry: "entry.js",
        pluginApiVersion: "^2.0.0",
      }),
    );
    served.set(
      ENTRY_URL,
      `globalThis.__apiCompatEvaluated = true;
       export default {
         id: "api-compat-demo",
         name: "API Compat Demo",
         version: "1.0.0",
         activate() {},
         deactivate() {},
       };`,
    );

    const result = await externalPlugins.loadExternalPlugins(manager, [], [MANIFEST_URL], {
      hostApiVersion: "1.0.0",
    });

    assert.equal(globals.__apiCompatEvaluated, false);
    assert.deepEqual(result.loadedPluginIds, []);
    assert.equal(result.issues.length, 1);
    assert.ok(result.issues[0].message.includes("API Compat Demo"));
    assert.ok(result.issues[0].message.includes("^2.0.0"));
    assert.ok(result.issues[0].message.includes("1.0.0"));
    assert.ok(result.issues[0].apiIncompatibleError instanceof PluginApiIncompatibleError);

    // A project restored and re-saved on an incompatible host must preserve the
    // refused external plugin's saved activation, position, and settings without
    // registering or evaluating the plugin.
    const app = { getPluginApiVersion: () => "1.0.0" } as GeoLibreAppAPI;
    manager.restoreProjectState(
      {
        manifestUrls: [MANIFEST_URL],
        activePluginIds: ["api-compat-demo"],
        mapControlPositions: { "api-compat-demo": "bottom-right" },
        settings: { "api-compat-demo": { threshold: 5 } },
      },
      app,
    );
    assert.equal(manager.list().length, 0);
    const saved = manager.getProjectState();
    assert.deepEqual(saved.activePluginIds, ["api-compat-demo"]);
    assert.equal(saved.mapControlPositions["api-compat-demo"], "bottom-right");
    assert.deepEqual(saved.settings["api-compat-demo"], { threshold: 5 });

    // Uninstalling the URL clears the compatibility deferral.
    externalPlugins.unloadRemovedUrlPlugins(manager, [], app);
    const afterUninstall = manager.getProjectState();
    assert.deepEqual(afterUninstall.activePluginIds, []);
    assert.equal(afterUninstall.mapControlPositions["api-compat-demo"], undefined);
    assert.equal(afterUninstall.settings["api-compat-demo"], undefined);
  });

  it("refuses a plugin that omits pluginApiVersion in plugin.json but declares an incompatible one on export", async () => {
    served.set(
      MANIFEST_URL,
      JSON.stringify({
        id: "api-compat-demo",
        name: "API Compat Demo",
        version: "1.0.0",
        entry: "entry.js",
      }),
    );
    served.set(
      ENTRY_URL,
      `export default {
         id: "api-compat-demo",
         name: "API Compat Demo",
         version: "1.0.0",
         pluginApiVersion: "^2.0.0",
         activate() {},
         deactivate() {},
       };`,
    );

    const result = await externalPlugins.loadExternalPlugins(manager, [], [MANIFEST_URL], {
      hostApiVersion: "1.0.0",
    });

    assert.deepEqual(result.loadedPluginIds, []);
    assert.equal(result.issues.length, 1);
    assert.ok(result.issues[0].apiIncompatibleError instanceof PluginApiIncompatibleError);
    assert.ok(result.issues[0].message.includes("API Compat Demo"));
    assert.ok(result.issues[0].message.includes("^2.0.0"));
    assert.ok(result.issues[0].message.includes("1.0.0"));
  });

  it("keeps compatibility deferral while another refused URL references the same id and never clobbers a registered plugin", async () => {
    const app = { getPluginApiVersion: () => "1.0.0" } as GeoLibreAppAPI;
    const secondManifestUrl = "http://localhost:7788/api-compat-mirror/plugin.json";
    const secondEntryUrl = "http://localhost:7788/api-compat-mirror/entry.js";
    const manifestJson = JSON.stringify({
      id: "api-compat-demo",
      name: "API Compat Demo",
      version: "2.0.0",
      entry: "entry.js",
      pluginApiVersion: "^2.0.0",
    });
    const entryJs = `export default {
      id: "api-compat-demo",
      name: "API Compat Demo",
      version: "2.0.0",
      activate() {},
      deactivate() {},
    };`;
    served.set(MANIFEST_URL, manifestJson);
    served.set(ENTRY_URL, entryJs);
    served.set(secondManifestUrl, manifestJson);
    served.set(secondEntryUrl, entryJs);

    await externalPlugins.loadExternalPlugins(manager, [], [MANIFEST_URL, secondManifestUrl], {
      hostApiVersion: "1.0.0",
    });
    manager.restoreProjectState(
      {
        manifestUrls: [MANIFEST_URL, secondManifestUrl],
        activePluginIds: ["api-compat-demo"],
        mapControlPositions: {},
        settings: { "api-compat-demo": { k: 1 } },
      },
      app,
    );
    // Removing only the first URL must keep deferral active for the second URL.
    externalPlugins.unloadRemovedUrlPlugins(manager, [secondManifestUrl], app);
    assert.deepEqual(manager.getProjectState().activePluginIds, ["api-compat-demo"]);
    assert.deepEqual(manager.getProjectState().settings["api-compat-demo"], { k: 1 });

    // Removing the last URL clears the deferral cleanly.
    externalPlugins.unloadRemovedUrlPlugins(manager, [], app);
    assert.deepEqual(manager.getProjectState().activePluginIds, []);

    // A registered plugin with the same id must not be clobbered by mark/clearApiIncompatible.
    manager.register(makePlugin({ id: "api-compat-demo", name: "Existing", engines: ["cesium"] }));
    manager.restoreProjectState(
      {
        manifestUrls: [],
        activePluginIds: ["api-compat-demo"],
        mapControlPositions: {},
        settings: {},
      },
      { getMapRenderer: () => "maplibre", getPluginApiVersion: () => "1.0.0" } as GeoLibreAppAPI,
    );
    manager.markApiIncompatible("api-compat-demo", new Error("stale"));
    assert.equal(manager.getLastActivationError("api-compat-demo"), undefined);
    manager.clearApiIncompatible("api-compat-demo");
    assert.deepEqual(manager.getProjectState().activePluginIds, ["api-compat-demo"]);
  });

  it("preserves a working installed URL plugin when an update declares an incompatible pluginApiVersion", async () => {
    const app = { getPluginApiVersion: () => "1.0.0" } as GeoLibreAppAPI;
    served.set(
      MANIFEST_URL,
      JSON.stringify({
        id: "api-compat-demo",
        name: "API Compat Demo",
        version: "1.0.0",
        entry: "entry.js",
        pluginApiVersion: "^1.0.0",
      }),
    );
    served.set(
      ENTRY_URL,
      `export default {
         id: "api-compat-demo",
         name: "API Compat Demo",
         version: "1.0.0",
         activate() {},
         deactivate() {},
       };`,
    );

    const loaded = await externalPlugins.loadExternalPlugins(manager, [], [MANIFEST_URL], {
      hostApiVersion: "1.0.0",
    });
    assert.deepEqual(loaded.loadedPluginIds, ["api-compat-demo"]);
    assert.equal(manager.activate("api-compat-demo", app), true);

    // Publish an incompatible v2 update at the same URL and attempt reload.
    served.set(
      MANIFEST_URL,
      JSON.stringify({
        id: "api-compat-demo",
        name: "API Compat Demo",
        version: "2.0.0",
        entry: "entry.js",
        pluginApiVersion: "^2.0.0",
      }),
    );
    await assert.rejects(
      () => externalPlugins.reloadExternalUrlPlugin(manager, MANIFEST_URL, app),
      PluginApiIncompatibleError,
    );

    // The previous v1 plugin remains registered and active.
    const stillLoaded = manager.list().find((p) => p.id === "api-compat-demo");
    assert.equal(stillLoaded?.version, "1.0.0");
    assert.equal(manager.isActive("api-compat-demo"), true);
  });

  it("surfaces localized apiVersionInvalid error for a malformed manifest pluginApiVersion", async () => {
    served.set(
      MANIFEST_URL,
      JSON.stringify({
        id: "api-compat-demo",
        name: "API Compat Demo",
        version: "1.0.0",
        entry: "entry.js",
        pluginApiVersion: "not-a-semver-range",
      }),
    );
    served.set(
      ENTRY_URL,
      `export default {
         id: "api-compat-demo",
         name: "API Compat Demo",
         version: "1.0.0",
         activate() {},
         deactivate() {},
       };`,
    );

    const result = await externalPlugins.loadExternalPlugins(manager, [], [MANIFEST_URL], {
      hostApiVersion: "1.0.0",
    });

    assert.deepEqual(result.loadedPluginIds, []);
    assert.equal(result.issues.length, 1);
    assert.ok(result.issues[0].apiIncompatibleError instanceof PluginApiIncompatibleError);
    assert.equal(result.issues[0].apiIncompatibleError.reason, "invalid-declaration");
    assert.ok(result.issues[0].message.includes("API Compat Demo"));
    assert.ok(result.issues[0].message.includes("not-a-semver-range"));
    assert.ok(result.issues[0].message.includes("1.0.0"));
  });

  it("loads a compatible external URL plugin and propagates pluginApiVersion onto the registered plugin", async () => {
    served.set(
      MANIFEST_URL,
      JSON.stringify({
        id: "api-compat-demo",
        name: "API Compat Demo",
        version: "1.0.0",
        entry: "entry.js",
        pluginApiVersion: "^1.0.0",
      }),
    );
    served.set(
      ENTRY_URL,
      `export default {
         id: "api-compat-demo",
         name: "API Compat Demo",
         version: "1.0.0",
         activate() {},
         deactivate() {},
       };`,
    );

    const result = await externalPlugins.loadExternalPlugins(manager, [], [MANIFEST_URL], {
      hostApiVersion: "1.0.0",
    });

    assert.deepEqual(result.issues, []);
    assert.deepEqual(result.loadedPluginIds, ["api-compat-demo"]);
    const registered = manager.list().find((p) => p.id === "api-compat-demo");
    assert.equal(registered?.pluginApiVersion, "^1.0.0");
  });

  it("rejects mismatched pluginApiVersion between plugin.json and the exported plugin", async () => {
    served.set(
      MANIFEST_URL,
      JSON.stringify({
        id: "api-compat-demo",
        name: "API Compat Demo",
        version: "1.0.0",
        entry: "entry.js",
        pluginApiVersion: "^1.0.0",
      }),
    );
    served.set(
      ENTRY_URL,
      `export default {
         id: "api-compat-demo",
         name: "API Compat Demo",
         version: "1.0.0",
         pluginApiVersion: "~1.0.0",
         activate() {},
         deactivate() {},
       };`,
    );

    const result = await externalPlugins.loadExternalPlugins(manager, [], [MANIFEST_URL], {
      hostApiVersion: "1.0.0",
    });

    assert.deepEqual(result.loadedPluginIds, []);
    assert.equal(result.issues.length, 1);
    assert.match(result.issues[0].message, /pluginApiVersion does not match plugin\.json/);
  });

  it("preserves pluginApiVersion separately from minGeoLibreVersion and rejects over-long values", async () => {
    const registryUrl = "https://example.com/api-version-registry.json";
    const overLong = `^1.0.0${" || ^2.0.0".repeat(25)}`;
    assert.ok(overLong.length > MAX_PLUGIN_API_VERSION_LENGTH);
    served.set(
      registryUrl,
      JSON.stringify({
        plugins: [
          {
            id: "dual-gated",
            name: "Dual Gated",
            version: "1.2.0",
            manifestUrl: "https://example.com/dual/plugin.json",
            minGeoLibreVersion: "3.0.0",
            pluginApiVersion: "^1.0.0",
          },
          {
            id: "legacy-only",
            name: "Legacy Only",
            version: "1.0.0",
            manifestUrl: "https://example.com/legacy/plugin.json",
            minGeoLibreVersion: "1.0.0",
          },
          {
            id: "overlong-api",
            name: "Overlong API",
            version: "1.0.0",
            manifestUrl: "https://example.com/overlong/plugin.json",
            pluginApiVersion: overLong,
          },
          {
            id: "numeric-api",
            name: "Numeric API",
            version: "1.0.0",
            manifestUrl: "https://example.com/numeric/plugin.json",
            pluginApiVersion: 2,
          },
          {
            id: "array-api",
            name: "Array API",
            version: "1.0.0",
            manifestUrl: "https://example.com/array/plugin.json",
            pluginApiVersion: ["^2.0.0"],
          },
          {
            id: "empty-api",
            name: "Empty API",
            version: "1.0.0",
            manifestUrl: "https://example.com/empty/plugin.json",
            pluginApiVersion: "",
          },
          {
            id: "whitespace-api",
            name: "Whitespace API",
            version: "1.0.0",
            manifestUrl: "https://example.com/whitespace/plugin.json",
            pluginApiVersion: "   ",
          },
        ],
      }),
    );

    const registry = await fetchPluginRegistryShared(registryUrl);
    assert.equal(registry.entries.length, 7);
    assert.equal(registry.entries[0].minGeoLibreVersion, "3.0.0");
    assert.equal(registry.entries[0].pluginApiVersion, "^1.0.0");
    assert.equal(registry.entries[1].minGeoLibreVersion, "1.0.0");
    assert.equal(registry.entries[1].pluginApiVersion, undefined);
    // An over-long declaration must not silently truncate to its valid "^1.0.0" prefix.
    const overlongCompat = checkPluginApiCompatibility(registry.entries[2], "1.0.0");
    assert.equal(overlongCompat.compatible, false);
    if (!overlongCompat.compatible) {
      assert.equal(overlongCompat.reason, "invalid-declaration");
    }
    // Non-string, empty, and whitespace-only declarations fail closed as invalid-declaration.
    for (const entry of registry.entries.slice(3)) {
      const compat = checkPluginApiCompatibility(entry, "1.0.0");
      assert.equal(compat.compatible, false, entry.id);
      if (!compat.compatible) {
        assert.equal(compat.reason, "invalid-declaration", entry.id);
      }
    }
  });
});

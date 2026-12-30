// The external plugin loader classes every plugin
// it imports, applies `plugins.requireSandboxForUntrusted`, and keeps the
// trust/runtime record Manage Plugins shows as badges.
import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import { strToU8, zipSync } from "fflate";
import type { PluginManager } from "../packages/plugins/src/plugin-manager";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

type ExternalPlugins = typeof import("../apps/geolibre-desktop/src/lib/external-plugins");

const MANIFEST_URL = "https://plugins.example.com/trust-demo/plugin.json";
const ENTRY_URL = "https://plugins.example.com/trust-demo/entry.js";
const STYLE_URL = "https://plugins.example.com/trust-demo/style.css";
const app = {} as GeoLibreAppAPI;

let served = new Map<string, string>();
let storage = new Map<string, string>();
let injectedStyles = 0;

function hostBundle(manifestExtra: Record<string, unknown> = {}): Map<string, string> {
  return new Map([
    [
      MANIFEST_URL,
      JSON.stringify({
        id: "trust-demo",
        name: "Trust Demo",
        version: "1.0.0",
        entry: "entry.js",
        style: "style.css",
        ...manifestExtra,
      }),
    ],
    [
      ENTRY_URL,
      `export default {
         id: "trust-demo",
         name: "Trust Demo",
         version: "1.0.0",
         activate() {},
         deactivate() {},
       };`,
    ],
    [STYLE_URL, ".trust-demo { color: red; }"],
  ]);
}

function installBrowserShims(): void {
  const globals = globalThis as Record<string, unknown>;
  globals.self = globalThis;
  globals.localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  };
  // The loader injects a host plugin's style into the document head and must
  // not do so for a sandboxed one; count the injections instead of a DOM.
  globals.document = {
    getElementById: () => null,
    createElement: () => ({ dataset: {} }),
    head: { append: () => void (injectedStyles += 1) },
  };
  globals.fetch = (input: unknown) => {
    const body = served.get(String(input).split("?")[0]);
    if (body === undefined) return Promise.resolve({ ok: false, status: 404 } as Response);
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: () => Promise.resolve(JSON.parse(body) as unknown),
      text: () => Promise.resolve(body),
    } as unknown as Response);
  };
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
}

const ENFORCED = { version: 1 as const, plugins: { requireSandboxForUntrusted: true } };

describe("external plugin trust records", () => {
  let externalPlugins: ExternalPlugins;
  let PluginManagerCtor: typeof PluginManager;
  let manager: PluginManager;

  before(async () => {
    installBrowserShims();
    externalPlugins = await import("../apps/geolibre-desktop/src/lib/external-plugins");
    ({ PluginManager: PluginManagerCtor } = await import("../packages/plugins/src/plugin-manager"));
  });

  beforeEach(() => {
    storage = new Map();
    served = hostBundle();
    injectedStyles = 0;
    manager = new PluginManagerCtor();
  });

  afterEach(() => {
    externalPlugins.unloadRemovedUrlPlugins(manager, [], app);
  });

  it("records a hand-typed URL plugin as unsigned local in the host runtime when policy allows it", async () => {
    const result = await externalPlugins.loadExternalPlugins(manager, [], [MANIFEST_URL], {
      policy: null,
    });
    assert.deepEqual(result.loadedPluginIds, ["trust-demo"]);
    const record = externalPlugins.getExternalPluginTrustRecords().get("trust-demo");
    assert.deepEqual(record, {
      pluginId: "trust-demo",
      source: "manifest-url",
      trust: "local-unsigned",
      runtime: "host",
      sandboxForced: false,
      permissions: [],
      hashPinned: false,
    });
    assert.equal(injectedStyles, 1, "a host plugin's style is injected");
  });

  it("classes a marketplace install as registry-reviewed from its pin when no registry is consulted", async () => {
    const { computePluginBundleHash } =
      await import("../apps/geolibre-desktop/src/lib/plugin-integrity");
    const { pinRegistryEntryBundle } =
      await import("../apps/geolibre-desktop/src/lib/plugin-registry");
    const entrySource = served.get(ENTRY_URL)!;
    const styleSource = served.get(STYLE_URL)!;
    const bundleSha256 = await computePluginBundleHash({
      entrySource,
      styleSource,
      manifest: JSON.parse(served.get(MANIFEST_URL)!),
    });
    // The marketplace pinned the announced hash at install time; the default
    // policy consults no registry on the next start.
    pinRegistryEntryBundle({
      id: "trust-demo",
      name: "Trust Demo",
      version: "1.0.0",
      manifestUrl: MANIFEST_URL,
      bundleSha256,
    });
    const result = await externalPlugins.loadExternalPlugins(manager, [], [MANIFEST_URL], {
      policy: null,
    });
    assert.deepEqual(result.loadedPluginIds, ["trust-demo"]);
    let record = externalPlugins.getExternalPluginTrustRecords().get("trust-demo");
    assert.equal(record?.source, "registry");
    assert.equal(record?.trust, "registry-reviewed");
    assert.equal(record?.hashPinned, true);
    assert.equal(record?.runtime, "host");

    // The pin never vouches for the host runtime: under the sandbox policy with
    // a registry that was consulted and does not list the URL, the registry wins.
    externalPlugins.unloadRemovedUrlPlugins(manager, [], app);
    manager = new PluginManagerCtor();
    const consulted = await externalPlugins.loadExternalPlugins(manager, [], [MANIFEST_URL], {
      policy: ENFORCED,
      registryConsulted: true,
    });
    assert.deepEqual(consulted.loadedPluginIds, ["trust-demo"]);
    record = externalPlugins.getExternalPluginTrustRecords().get("trust-demo");
    assert.equal(record?.source, "manifest-url");
    assert.equal(record?.trust, "local-unsigned");
    assert.equal(record?.runtime, "worker");
    assert.equal(record?.sandboxForced, true);
  });

  it("leaves no trust record behind when an archive install is refused for an id clash", async () => {
    // The id belongs to a plugin no external source loaded (a built-in).
    manager.register({
      id: "trust-demo",
      name: "Built-in Trust Demo",
      version: "0.1.0",
      activate() {},
      deactivate() {},
    });
    const bytes = zipSync({
      "plugin.json": strToU8(served.get(MANIFEST_URL)!),
      "entry.js": strToU8(served.get(ENTRY_URL)!),
      "style.css": strToU8(served.get(STYLE_URL)!),
    });
    await assert.rejects(
      externalPlugins.installWebPluginArchive(manager, "demo.zip", bytes, app, null),
      /already registered/,
    );
    assert.equal(externalPlugins.getExternalPluginTrustRecords().has("trust-demo"), false);
    assert.deepEqual(
      manager.list().map((plugin) => plugin.name),
      ["Built-in Trust Demo"],
    );
  });

  it("forces an unsigned host plugin into the worker sandbox under requireSandboxForUntrusted and withholds its style", async () => {
    let notified = 0;
    const unsubscribe = externalPlugins.subscribeToExternalPluginTrust(() => void (notified += 1));
    const result = await externalPlugins.loadExternalPlugins(manager, [], [MANIFEST_URL], {
      policy: ENFORCED,
    });
    unsubscribe();
    assert.deepEqual(result.loadedPluginIds, ["trust-demo"]);
    assert.deepEqual(result.issues, []);
    const record = externalPlugins.getExternalPluginTrustRecords().get("trust-demo");
    assert.equal(record?.trust, "local-unsigned");
    assert.equal(record?.runtime, "worker");
    assert.equal(record?.sandboxForced, true);
    assert.deepEqual(record?.permissions, [], "default deny: nothing granted");
    assert.ok(notified >= 1, "subscribers learn about the record");
    assert.equal(injectedStyles, 0, "a sandboxed plugin's CSS never reaches the host document");
    // The registered plugin is the sandbox wrapper, not the module's own object.
    assert.equal(manager.list().length, 1);
    assert.equal(manager.list()[0].id, "trust-demo");
  });

  it("keeps the host runtime for a bundled drop-in and for a reviewed registry entry marked trustedHost", async () => {
    const bundled = await externalPlugins.loadExternalPlugins(manager, [], [MANIFEST_URL], {
      policy: ENFORCED,
      bundledManifestUrls: [MANIFEST_URL],
    });
    assert.deepEqual(bundled.loadedPluginIds, ["trust-demo"]);
    let record = externalPlugins.getExternalPluginTrustRecords().get("trust-demo");
    assert.equal(record?.trust, "first-party-bundled");
    assert.equal(record?.runtime, "host");
    externalPlugins.unloadRemovedUrlPlugins(manager, [], app);
    assert.equal(
      externalPlugins.getExternalPluginTrustRecords().has("trust-demo"),
      false,
      "unloading forgets the record",
    );

    manager = new PluginManagerCtor();
    const trusted = await externalPlugins.loadExternalPlugins(manager, [], [MANIFEST_URL], {
      policy: ENFORCED,
      registryManifestUrls: [MANIFEST_URL],
      registryReviewedManifestUrls: [MANIFEST_URL],
      registryTrustedHostManifestUrls: [MANIFEST_URL],
    });
    assert.deepEqual(trusted.loadedPluginIds, ["trust-demo"]);
    record = externalPlugins.getExternalPluginTrustRecords().get("trust-demo");
    assert.equal(record?.trust, "registry-reviewed");
    assert.equal(record?.hashPinned, true);
    assert.equal(record?.runtime, "host");
    assert.equal(record?.sandboxForced, false);
  });

  it("sandboxes a reviewed registry entry the registry does not vouch for as host", async () => {
    const result = await externalPlugins.loadExternalPlugins(manager, [], [MANIFEST_URL], {
      policy: ENFORCED,
      registryManifestUrls: [MANIFEST_URL],
      registryReviewedManifestUrls: [MANIFEST_URL],
    });
    assert.deepEqual(result.loadedPluginIds, ["trust-demo"]);
    const record = externalPlugins.getExternalPluginTrustRecords().get("trust-demo");
    assert.equal(record?.trust, "registry-reviewed");
    assert.equal(record?.runtime, "worker");
    assert.equal(record?.sandboxForced, true);
  });

  it("records a self-sandboxing manifest with its requested capabilities", async () => {
    served = hostBundle({ runtime: "worker", permissions: { capabilities: ["mapRead", "ui"] } });
    const result = await externalPlugins.loadExternalPlugins(manager, [], [MANIFEST_URL], {
      policy: null,
    });
    assert.deepEqual(result.loadedPluginIds, ["trust-demo"]);
    const record = externalPlugins.getExternalPluginTrustRecords().get("trust-demo");
    assert.equal(record?.runtime, "worker");
    assert.equal(record?.sandboxForced, false);
    assert.deepEqual(record?.permissions, ["mapRead", "ui"]);
    assert.equal(injectedStyles, 0);
  });
});

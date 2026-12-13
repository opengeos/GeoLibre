import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GeoLibreAppAPI, GeoLibreExternalPluginManifest } from "@geolibre/plugins";
import { PluginManager } from "../packages/plugins/src/plugin-manager";
import {
  isExternalPluginManifest,
  isPluginPermissionManifest,
  type ExternalPluginBundle,
} from "../apps/geolibre-desktop/src/lib/plugin-archive-unpack";
import {
  computeLegacyPluginBundleHash,
  computePluginBundleHash,
} from "../apps/geolibre-desktop/src/lib/plugin-integrity";
import {
  PluginPermissionEnforcer,
  SandboxedPluginHost,
  buildIframeSandboxSrcdoc,
  buildOpaqueWorkerHostSrcdoc,
  buildOpaqueWorkerLauncherScript,
  buildWorkerSandboxBootstrap,
  createOpaqueWorkerTransport,
  createSandboxedExternalPlugin,
  getSandboxedPluginHost,
  isValidSandboxGuestMessage,
  resolvePluginRuntimeMode,
  subscribeSandboxedPluginUi,
  validateDeclarativeUiTree,
  type DeclarativeUiNode,
  type SandboxGuestMessage,
  type SandboxHostMessage,
  type SandboxTransport,
} from "../apps/geolibre-desktop/src/lib/sandboxed-plugin-runtime";

function createMockTransport() {
  const hostSent: SandboxHostMessage[] = [];
  let guestHandler: ((msg: SandboxGuestMessage) => void) | null = null;
  let terminated = false;
  const transport: SandboxTransport = {
    postMessage(msg) {
      hostSent.push(msg);
    },
    onMessage(handler) {
      guestHandler = handler;
    },
    terminate() {
      terminated = true;
    },
  };
  return {
    transport,
    hostSent,
    isTerminated: () => terminated,
    emitFromGuest: (msg: SandboxGuestMessage) => guestHandler?.(msg),
  };
}

function createFakeAppApi(): GeoLibreAppAPI & {
  addedLayers: string[];
  removedLayers: string[];
  views: unknown[];
} {
  const addedLayers: string[] = [];
  const removedLayers: string[] = [];
  const views: unknown[] = [];
  return {
    addedLayers,
    removedLayers,
    views,
    getMap: () => ({
      getCenter: () => ({ lng: -122.4, lat: 37.78 }),
      getZoom: () => 10,
      getBearing: () => 0,
      getPitch: () => 0,
      jumpTo: (view: unknown) => {
        views.push(view);
      },
    }),
    listLayers: () => [
      {
        id: "layer-1",
        name: "Parks",
        type: "geojson",
        visible: true,
      },
    ],
    addGeoJsonLayer: (name: string) => {
      addedLayers.push(name);
      return `added-${addedLayers.length}`;
    },
    removeLayer: (id: string) => {
      removedLayers.push(id);
    },
  } as unknown as GeoLibreAppAPI & {
    addedLayers: string[];
    removedLayers: string[];
    views: unknown[];
  };
}

describe("Pillar 6.1: Capability-sandboxed external plugin runtime", () => {
  it("validates runtime mode and explicit permission manifests", () => {
    const validManifest: GeoLibreExternalPluginManifest = {
      id: "community-weather",
      name: "Community Weather",
      version: "1.0.0",
      entry: "index.js",
      runtime: "worker",
      permissions: {
        capabilities: ["mapRead", "layersWrite", "ui", "network"],
        allowedHosts: ["api.weather.gov"],
        maxUiNodes: 100,
      },
    };
    assert.equal(isExternalPluginManifest(validManifest), true);
    // Manifests requesting "worker" run in the off-main-thread opaque-origin Web Worker sandbox
    assert.equal(resolvePluginRuntimeMode(validManifest), "worker");
    assert.equal(resolvePluginRuntimeMode({ ...validManifest, runtime: "iframe" }), "iframe");

    // Reject unknown capabilities, wildcard hosts, and invalid maxUiNodes
    assert.equal(isPluginPermissionManifest({ capabilities: ["rootAccess"] }), false);
    assert.equal(
      isPluginPermissionManifest({
        capabilities: ["network"],
        allowedHosts: ["*.example.com"],
      }),
      false,
    );
    assert.equal(isPluginPermissionManifest({ capabilities: ["ui"], maxUiNodes: 0 }), false);
    assert.equal(isExternalPluginManifest({ ...validManifest, runtime: "eval" }), false);
    // Contradictory host runtime + declared permissions is rejected
    assert.equal(isExternalPluginManifest({ ...validManifest, runtime: "host" }), false);
    assert.throws(
      () =>
        resolvePluginRuntimeMode({
          runtime: "host",
          permissions: { capabilities: ["ui"] },
        }),
      /cannot declare "permissions"/,
    );
    // Manifest with permissions but omitted runtime defaults to off-main-thread opaque worker
    assert.equal(resolvePluginRuntimeMode({ permissions: { capabilities: ["ui"] } }), "worker");
    // Untrusted policy forces off-main-thread opaque worker even on legacy manifests
    assert.equal(resolvePluginRuntimeMode({}, { requireSandboxForUntrusted: true }), "worker");
  });

  it("enforces capabilities and blocks non-HTTPS, private-IP, and non-allowlisted network hosts", () => {
    const enforcer = new PluginPermissionEnforcer("test-plugin", {
      capabilities: ["mapRead", "network"],
      allowedHosts: ["api.open-meteo.com"],
    });

    assert.equal(enforcer.has("mapRead"), true);
    assert.equal(enforcer.has("mapWrite"), false);
    assert.throws(() => enforcer.assertCapability("mapWrite", "map.setView"), /Permission denied/);

    // Allowed public HTTPS host succeeds
    const ok = enforcer.assertNetworkUrlAllowed("https://api.open-meteo.com/v1/forecast");
    assert.equal(ok.hostname, "api.open-meteo.com");

    // Public domains starting with "fd" (e.g. fdsn.org) must NOT be misclassified as IPv6 ULA
    const fdsnEnforcer = new PluginPermissionEnforcer("fdsn-plugin", {
      capabilities: ["network"],
      allowedHosts: ["fdsn.org"],
    });
    assert.equal(
      fdsnEnforcer.assertNetworkUrlAllowed("https://fdsn.org/ws/event/1").hostname,
      "fdsn.org",
    );
    assert.throws(
      () => fdsnEnforcer.assertNetworkUrlAllowed("https://[fd12:3456::1]/secret"),
      /private\/local host/,
    );

    // Non-HTTPS, localhost/SSRF, and non-allowlisted hosts are blocked
    assert.throws(
      () => enforcer.assertNetworkUrlAllowed("http://api.open-meteo.com/v1/forecast"),
      /only HTTPS/,
    );
    assert.throws(
      () => enforcer.assertNetworkUrlAllowed("https://127.0.0.1/secret"),
      /private\/local host/,
    );
    assert.throws(
      () => enforcer.assertNetworkUrlAllowed("https://169.254.169.254/latest/meta-data"),
      /private\/local host/,
    );
    assert.throws(
      () => enforcer.assertNetworkUrlAllowed("https://evil.example.org/exfil"),
      /allowedHosts/,
    );
  });

  it("blocks local names however they're written, even when allowedHosts lists them", () => {
    const localHosts = [
      "localhost.",
      "nas.local.",
      "intranet-wiki",
      "printer.home.arpa",
      "localhost.localdomain",
    ];
    const enforcer = new PluginPermissionEnforcer("local-names", {
      capabilities: ["network"],
      allowedHosts: [...localHosts, "api.example.com"],
    });
    for (const host of localHosts) {
      assert.throws(
        () => enforcer.assertNetworkUrlAllowed(`https://${host}/data.json`),
        /private\/local host/,
        host,
      );
    }
    assert.equal(
      enforcer.assertNetworkUrlAllowed("https://api.example.com/v1").hostname,
      "api.example.com",
    );
  });

  it("validates and bounds declarative JSON UI trees without allowing raw HTML", () => {
    const tree = validateDeclarativeUiTree({
      kind: "stack",
      direction: "column",
      gap: 12,
      children: [
        { kind: "text", text: "Weather Overlay", tone: "default" },
        { kind: "badge", label: "Live" },
        {
          kind: "toggle",
          id: "show-radar",
          label: "Show radar",
          checked: true,
        },
        { kind: "button", id: "refresh", label: "Refresh", variant: "primary" },
      ],
    });
    assert.equal(tree.kind, "stack");
    assert.equal(tree.children.length, 4);

    // Reject unknown node kinds (e.g. raw html/script) and node count overflow
    assert.throws(
      () =>
        validateDeclarativeUiTree({
          kind: "html",
          content: "<script>alert(1)</script>",
        }),
      /Unsupported declarative UI node kind/,
    );
    assert.throws(
      () =>
        validateDeclarativeUiTree(
          {
            kind: "stack",
            children: [{ kind: "divider" }, { kind: "divider" }, { kind: "divider" }],
          },
          3,
        ),
      /exceeds maximum node limit/,
    );
  });

  it("generates isolated worker bootstrap and CSP-hardened iframe sandbox srcdoc", () => {
    const workerSrc = buildWorkerSandboxBootstrap("module.exports = { activate() {} };");
    assert.ok(workerSrc.includes('kind: "rpc:request"'));
    assert.ok(workerSrc.includes('kind: "lifecycle:ready"'));

    const iframeDoc = buildIframeSandboxSrcdoc("module.exports = { activate() {} };</script>");
    assert.ok(iframeDoc.includes("Content-Security-Policy"));
    assert.ok(iframeDoc.includes("connect-src 'none'"));
    assert.ok(iframeDoc.includes("<\\/script"));
    assert.ok(iframeDoc.includes("window.parent.postMessage"));
  });

  it("mediates full lifecycle, capability-gated RPCs, declarative UI, storage, and network proxying", async () => {
    const mock = createMockTransport();
    const renderedUis: DeclarativeUiNode[] = [];
    const bundle: ExternalPluginBundle = {
      archiveName: "weather.zip",
      manifest: {
        id: "sandbox-weather",
        name: "Sandbox Weather",
        version: "1.0.0",
        entry: "index.js",
        runtime: "worker",
        permissions: {
          capabilities: ["mapRead", "layersRead", "layersWrite", "ui", "network", "storage"],
          allowedHosts: ["api.open-meteo.com"],
        },
      },
      entrySource: "module.exports = { activate() {} };",
    };

    const { plugin, host } = createSandboxedExternalPlugin(bundle, "iframe", {
      transportFactory: () => mock.transport,
      fetchImpl: (async () => ({
        ok: true,
        status: 200,
        text: async () => '{"temp":21}',
      })) as unknown as typeof fetch,
      onUiRender: (_id, tree) => renderedUis.push(tree),
    });

    const app = createFakeAppApi();
    const activatePromise = plugin.activate(app);

    // Guest signals ready -> host dispatches lifecycle:activate and observes outcome
    const activationPromise = host.waitForActivation();
    mock.emitFromGuest({ kind: "lifecycle:ready" });
    assert.equal(mock.hostSent.at(-1)?.kind, "lifecycle:activate");
    mock.emitFromGuest({ kind: "lifecycle:activate-result", ok: true });
    assert.equal(await activationPromise, true);
    assert.equal(await activatePromise, true);
    assert.deepEqual(host.getActivationOutcome(), { ok: true });

    // Allowed RPCs succeed
    const viewResp = await host.handleRpc({
      kind: "rpc:request",
      id: "1",
      method: "map.getView",
    });
    assert.equal(viewResp.ok, true);
    assert.equal((viewResp.result as { zoom: number }).zoom, 10);

    // Denied RPC (mapWrite was NOT granted) fails cleanly
    const deniedResp = await host.handleRpc({
      kind: "rpc:request",
      id: "2",
      method: "map.setView",
      params: { view: { center: [0, 0], zoom: 2, bearing: 0, pitch: 0 } },
    });
    assert.equal(deniedResp.ok, false);
    assert.match(deniedResp.error ?? "", /mapWrite/);
    assert.equal(app.views.length, 0);

    // Declarative UI render + UI event back to guest
    const uiResp = await host.handleRpc({
      kind: "rpc:request",
      id: "3",
      method: "ui.render",
      params: { tree: { kind: "button", id: "go", label: "Run" } },
    });
    assert.equal(uiResp.ok, true);
    assert.equal(renderedUis.length, 1);
    host.dispatchUiEvent("go", true);
    assert.deepEqual(mock.hostSent.at(-1), {
      kind: "ui:event",
      controlId: "go",
      value: true,
    });

    // Scoped storage + allowlisted HTTPS fetch + GeoJSON layer addition
    assert.equal(
      (
        await host.handleRpc({
          kind: "rpc:request",
          id: "4",
          method: "storage.set",
          params: { key: "unit", value: "metric" },
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await host.handleRpc({
          kind: "rpc:request",
          id: "5",
          method: "storage.get",
          params: { key: "unit" },
        })
      ).result,
      "metric",
    );
    const fetchResp = await host.handleRpc({
      kind: "rpc:request",
      id: "6",
      method: "network.fetch",
      params: { url: "https://api.open-meteo.com/v1/forecast" },
    });
    assert.equal(fetchResp.ok, true);
    assert.equal(fetchResp.result, '{"temp":21}');

    const addResp = await host.handleRpc({
      kind: "rpc:request",
      id: "7",
      method: "layers.addGeoJson",
      params: {
        name: "Stations",
        geojson: { type: "FeatureCollection", features: [] },
      },
    });
    assert.equal(addResp.ok, true);
    assert.deepEqual(app.addedLayers, ["Stations"]);

    // Plugin cannot remove user-owned layers, only layers it created
    const foreignRemove = await host.handleRpc({
      kind: "rpc:request",
      id: "8",
      method: "layers.remove",
      params: { layerId: "layer-1" },
    });
    assert.equal(foreignRemove.ok, false);
    assert.match(foreignRemove.error ?? "", /only remove layers created by this plugin/);
    const ownRemove = await host.handleRpc({
      kind: "rpc:request",
      id: "9",
      method: "layers.remove",
      params: { layerId: "added-1" },
    });
    assert.equal(ownRemove.ok, true);
    assert.deepEqual(app.removedLayers, ["added-1"]);

    // Global UI subscription observes deactivation cleanup
    const uiEvents: Array<[string, DeclarativeUiNode | null]> = [];
    const unsubscribe = subscribeSandboxedPluginUi((pluginId, tree) => {
      uiEvents.push([pluginId, tree]);
    });

    // Deactivation terminates the worker cleanly and unregisters the host
    assert.equal(getSandboxedPluginHost("sandbox-weather"), host);
    plugin.deactivate(app);
    unsubscribe();
    assert.equal(mock.isTerminated(), true);
    assert.equal(getSandboxedPluginHost("sandbox-weather"), undefined);
    assert.deepEqual(uiEvents, [["sandbox-weather", null]]);
  });

  it("hardens IPv6/CGNAT SSRF checks, blob iframe CSP, storage types, fetch credentials/abort, and bundle hashing", async () => {
    const enforcer = new PluginPermissionEnforcer("net-test", {
      capabilities: ["network"],
      allowedHosts: ["[::]", "[::ffff:127.0.0.1]", "100.64.0.1", "api.example.com"],
    });
    assert.throws(() => enforcer.assertNetworkUrlAllowed("https://[::]/"), /private|local|not in/);
    assert.throws(
      () => enforcer.assertNetworkUrlAllowed("https://[::ffff:127.0.0.1]/"),
      /private|local|not in/,
    );
    assert.throws(
      () => enforcer.assertNetworkUrlAllowed("https://100.64.0.1/"),
      /private|local|not in/,
    );
    assert.equal(
      enforcer.assertNetworkUrlAllowed("https://api.example.com/v1").hostname,
      "api.example.com",
    );

    // Blob-loaded iframe srcdoc uses script-src blob: with no unsafe-inline
    const blobDoc = buildIframeSandboxSrcdoc("module.exports = {};", "blob:https://app.test/123");
    assert.ok(blobDoc.includes("script-src blob:"));
    assert.ok(!blobDoc.includes("unsafe-inline"));
    assert.ok(blobDoc.includes('<script src="blob:https://app.test/123"></script>'));

    // Top-level entry errors post lifecycle:activate-result instead of hanging
    const workerSrc = buildWorkerSandboxBootstrap("throw new Error('boom');");
    assert.ok(workerSrc.includes("__loadError !== null"));
    assert.ok(workerSrc.includes("lifecycle:activate-result"));

    // Fetch passes credentials: "omit" and aborts unfinished response on HTTP error
    let capturedInit: RequestInit | undefined;
    let signalAbortedAfterError = false;
    const host = new SandboxedPluginHost(
      {
        archiveName: "net.zip",
        manifest: {
          id: "net-test",
          name: "Net Test",
          version: "1.0.0",
          entry: "index.js",
          runtime: "iframe",
          permissions: {
            capabilities: ["network", "storage"],
            allowedHosts: ["api.example.com"],
          },
        },
        entrySource: "module.exports = {};",
      },
      "iframe",
      {
        transportFactory: () => createMockTransport().transport,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          capturedInit = init;
          return { ok: false, status: 404, text: async () => "" };
        }) as unknown as typeof fetch,
      },
    );
    host.start(createFakeAppApi());
    const errResp = await host.handleRpc({
      kind: "rpc:request",
      id: "err-1",
      method: "network.fetch",
      params: { url: "https://api.example.com/missing" },
    });
    assert.equal(errResp.ok, false);
    assert.equal(capturedInit?.credentials, "omit");
    assert.equal(capturedInit?.redirect, "error");
    signalAbortedAfterError = Boolean(capturedInit?.signal?.aborted);
    assert.equal(signalAbortedAfterError, true);

    // storage.set rejects non-string values instead of coercing to ""
    const badStorage = await host.handleRpc({
      kind: "rpc:request",
      id: "st-1",
      method: "storage.set",
      params: { key: "k", value: { nested: true } },
    });
    assert.equal(badStorage.ok, false);
    assert.match(badStorage.error ?? "", /string value/);
    host.stop();

    // Bundle hash changes when runtime, permissions, id, assistant, or activeByDefault change
    const legacyHashNoManifest = await computeLegacyPluginBundleHash({
      entrySource: "export default {};",
    });
    const legacyHashPlainManifest = await computeLegacyPluginBundleHash({
      entrySource: "export default {};",
      manifest: {},
    });
    assert.equal(legacyHashNoManifest, legacyHashPlainManifest);
    const v2HashPlain = await computePluginBundleHash({
      entrySource: "export default {};",
      manifest: { id: "demo" },
    });
    assert.match(v2HashPlain, /^v2:[0-9a-f]{64}$/);
    const sandboxHashA = await computePluginBundleHash({
      entrySource: "export default {};",
      manifest: {
        id: "demo",
        runtime: "iframe",
        permissions: { capabilities: ["mapRead"] },
      },
    });
    const sandboxHashB = await computePluginBundleHash({
      entrySource: "export default {};",
      manifest: {
        id: "demo",
        runtime: "iframe",
        permissions: { capabilities: ["mapRead", "network"] },
      },
    });
    assert.notEqual(sandboxHashA, v2HashPlain);
    assert.notEqual(sandboxHashA, sandboxHashB);
  });

  it("propagates async sandbox activation failures and timeouts to PluginManager", async () => {
    const mock = createMockTransport();
    const bundle: ExternalPluginBundle = {
      archiveName: "failing.zip",
      manifest: {
        id: "sandbox-fail",
        name: "Sandbox Fail",
        version: "1.0.0",
        entry: "index.js",
        runtime: "iframe",
        permissions: { capabilities: ["ui"] },
      },
      entrySource: "throw new Error('bad init');",
    };

    const { plugin } = createSandboxedExternalPlugin(bundle, "iframe", {
      transportFactory: () => mock.transport,
    });

    const manager = new PluginManager();
    const reportedErrors: Array<[string, unknown]> = [];
    manager.onActivationError((pluginId, error) => {
      reportedErrors.push([pluginId, error]);
    });
    manager.register(plugin);

    const activation = manager.activate("sandbox-fail", createFakeAppApi());
    mock.emitFromGuest({
      kind: "lifecycle:activate-result",
      ok: false,
      error: "bad init",
    });
    assert.equal(await activation, false);
    assert.equal(manager.isActive("sandbox-fail"), false);
    assert.equal(reportedErrors.length, 1);
    assert.equal(reportedErrors[0]![0], "sandbox-fail");
    assert.match(String(reportedErrors[0]![1]), /bad init/);
    assert.match(String(manager.getLastActivationError("sandbox-fail")), /bad init/);

    // Activation timeout also surfaces an error cleanly
    const timeoutMock = createMockTransport();
    const { plugin: slowPlugin } = createSandboxedExternalPlugin(
      { ...bundle, manifest: { ...bundle.manifest, id: "sandbox-timeout" } },
      "iframe",
      {
        transportFactory: () => timeoutMock.transport,
        activationTimeoutMs: 20,
      },
    );
    manager.register(slowPlugin);
    const timeoutResult = await manager.activate("sandbox-timeout", createFakeAppApi());
    assert.equal(timeoutResult, false);
    assert.equal(manager.isActive("sandbox-timeout"), false);
    assert.match(String(manager.getLastActivationError("sandbox-timeout")), /timed out/);
    assert.equal(timeoutMock.isTerminated(), true);

    // User deactivation while activation is still pending resolves cleanly without reporting an error.
    const cancelMock = createMockTransport();
    const cancelErrors: Array<[string, unknown]> = [];
    const cancelManager = new PluginManager();
    cancelManager.onActivationError((pluginId, error) => cancelErrors.push([pluginId, error]));
    const { plugin: cancelPlugin } = createSandboxedExternalPlugin(
      { ...bundle, manifest: { ...bundle.manifest, id: "sandbox-cancel" } },
      "iframe",
      {
        transportFactory: () => cancelMock.transport,
        activationTimeoutMs: 500,
      },
    );
    cancelManager.register(cancelPlugin);
    const appApi = createFakeAppApi();
    const pendingActivation = cancelManager.activate("sandbox-cancel", appApi);
    cancelPlugin.deactivate?.(appApi);
    assert.equal(await pendingActivation, false);
    assert.equal(cancelErrors.length, 0);
    assert.equal(cancelManager.getLastActivationError("sandbox-cancel"), undefined);
  });

  it("rejects embedded credentials and non-default ports unless explicitly allowlisted", () => {
    const enforcer = new PluginPermissionEnforcer("port-cred-plugin", {
      capabilities: ["network"],
      allowedHosts: ["api.open-meteo.com", "user:pass@evil.example.com"],
    });

    // Explicit default HTTPS port 443 is permitted
    assert.equal(
      enforcer.assertNetworkUrlAllowed("https://api.open-meteo.com:443/v1/forecast").hostname,
      "api.open-meteo.com",
    );

    // Embedded credentials are always rejected
    assert.throws(
      () => enforcer.assertNetworkUrlAllowed("https://user:pass@api.open-meteo.com/v1"),
      /embedded credentials/,
    );
    assert.throws(
      () => enforcer.assertNetworkUrlAllowed("https://user@api.open-meteo.com/v1"),
      /embedded credentials/,
    );
    assert.throws(
      () => enforcer.assertNetworkUrlAllowed("https://:pass@api.open-meteo.com/v1"),
      /embedded credentials/,
    );

    // Non-default port is rejected when allowedHosts only lists the bare hostname
    assert.throws(
      () => enforcer.assertNetworkUrlAllowed("https://api.open-meteo.com:8443/v1"),
      /non-default port/,
    );

    // allowedHosts entry containing credentials is ignored during normalization
    assert.throws(
      () => enforcer.assertNetworkUrlAllowed("https://evil.example.com/v1"),
      /allowedHosts/,
    );

    // Explicit host:port allowlist permits only that exact port
    const customPortEnforcer = new PluginPermissionEnforcer("custom-port-plugin", {
      capabilities: ["network"],
      allowedHosts: ["api.open-meteo.com:8443"],
    });
    const allowedCustom = customPortEnforcer.assertNetworkUrlAllowed(
      "https://api.open-meteo.com:8443/v1",
    );
    assert.equal(allowedCustom.host, "api.open-meteo.com:8443");
    assert.throws(
      () => customPortEnforcer.assertNetworkUrlAllowed("https://api.open-meteo.com:9443/v1"),
      /allowedHosts/,
    );
    assert.throws(
      () => customPortEnforcer.assertNetworkUrlAllowed("https://api.open-meteo.com/v1"),
      /allowedHosts/,
    );
  });

  it("enforces opaque null origin and terminates iframe transport on post-boot navigation", async () => {
    const prevDocument = globalThis.document;
    const prevWindow = globalThis.window;
    const prevCreateObjectURL = URL.createObjectURL;
    const prevRevokeObjectURL = URL.revokeObjectURL;

    const postedToIframe: Array<{ msg: unknown; targetOrigin: string }> = [];
    const fakeContentWindow = {
      postMessage(msg: unknown, targetOrigin: string) {
        postedToIframe.push({ msg, targetOrigin });
      },
    };
    const iframeListeners = new Map<string, Set<() => void>>();
    const windowListeners = new Map<string, Set<(ev: MessageEvent) => void>>();
    let removedFromDom = false;
    let revokedUrl: string | null = null;

    const fakeIframe = {
      style: { display: "" },
      srcdoc: "",
      contentWindow: fakeContentWindow,
      setAttribute() {},
      addEventListener(type: string, fn: () => void) {
        let set = iframeListeners.get(type);
        if (!set) {
          set = new Set();
          iframeListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        iframeListeners.get(type)?.delete(fn);
      },
      remove() {
        removedFromDom = true;
      },
    };

    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: {
          createElement(tag: string) {
            assert.equal(tag, "iframe");
            return fakeIframe;
          },
          body: {
            appendChild() {},
          },
        },
      });
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: {
          addEventListener(type: string, fn: (ev: MessageEvent) => void) {
            let set = windowListeners.get(type);
            if (!set) {
              set = new Set();
              windowListeners.set(type, set);
            }
            set.add(fn);
          },
          removeEventListener(type: string, fn: (ev: MessageEvent) => void) {
            windowListeners.get(type)?.delete(fn);
          },
        },
      });
      URL.createObjectURL = () => "blob:https://geolibre.test/bootstrap-1";
      URL.revokeObjectURL = (url: string) => {
        revokedUrl = url;
      };

      const bundle: ExternalPluginBundle = {
        archiveName: "nav.zip",
        manifest: {
          id: "iframe-nav-guard",
          name: "Nav Guard",
          version: "1.0.0",
          entry: "index.js",
          runtime: "iframe",
          permissions: { capabilities: ["mapRead", "ui"] },
        },
        entrySource: "module.exports = { activate() {} };",
      };

      const uiUpdates: Array<[string, DeclarativeUiNode | null]> = [];
      const unsubscribeUi = subscribeSandboxedPluginUi((pluginId, tree) => {
        uiUpdates.push([pluginId, tree]);
      });

      const host = new SandboxedPluginHost(bundle, "iframe");
      host.start(createFakeAppApi());

      const emitMessage = (origin: string, data: unknown, source: unknown = fakeContentWindow) => {
        for (const fn of [...(windowListeners.get("message") ?? [])]) {
          fn({ origin, data, source } as MessageEvent);
        }
      };
      const emitIframeLoad = () => {
        for (const fn of [...(iframeListeners.get("load") ?? [])]) {
          fn();
        }
      };

      // Initial load completes boot without terminating the transport
      emitIframeLoad();
      assert.equal(removedFromDom, false);

      // Messages from non-opaque origins (even from the iframe window) must be ignored
      emitMessage("https://evil.example", { kind: "lifecycle:ready" });
      assert.equal(postedToIframe.length, 0);

      // Messages from the sandboxed opaque "null" origin are accepted
      emitMessage("null", { kind: "lifecycle:ready" });
      assert.equal(postedToIframe.length, 1);
      assert.deepEqual(postedToIframe[0]?.msg, {
        kind: "lifecycle:activate",
        pluginId: "iframe-nav-guard",
      });
      emitMessage("null", { kind: "lifecycle:activate-result", ok: true });
      await host.handleRpc({
        kind: "rpc:request",
        id: "ui-1",
        method: "ui.render",
        params: { tree: { kind: "text", text: "Active" } },
      });
      assert.equal(getSandboxedPluginHost("iframe-nav-guard"), host);
      assert.ok(host.getLatestUiTree() !== null);

      // A subsequent load event indicates navigation away from srcdoc -> immediate teardown + host cleanup
      emitIframeLoad();
      assert.equal(removedFromDom, true);
      assert.equal(revokedUrl, "blob:https://geolibre.test/bootstrap-1");
      assert.equal(iframeListeners.get("load")?.size ?? 0, 0);
      assert.equal(windowListeners.get("message")?.size ?? 0, 0);
      assert.equal(getSandboxedPluginHost("iframe-nav-guard"), undefined);
      assert.equal(host.getLatestUiTree(), null);
      assert.deepEqual(uiUpdates.at(-1), ["iframe-nav-guard", null]);

      // Subsequent messages and explicit stop() have no effect after navigation termination
      emitMessage("null", { kind: "lifecycle:ready" });
      assert.equal(postedToIframe.length, 1);

      host.stop();
      unsubscribeUi();
    } finally {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: prevDocument,
      });
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: prevWindow,
      });
      URL.createObjectURL = prevCreateObjectURL;
      URL.revokeObjectURL = prevRevokeObjectURL;
    }
  });

  it("runs off-main-thread opaque-origin Web Worker transport over MessageChannel with strict CSP and isolation", async () => {
    // 1. Validate CSP and MessageChannel bootstrap artifacts
    const workerSrc = buildWorkerSandboxBootstrap("module.exports = { activate() {} };");
    assert.ok(workerSrc.includes('msg.kind === "sandbox:init-port"'));
    assert.ok(workerSrc.includes("__port.postMessage"));
    assert.ok(workerSrc.includes("__blockedGlobals"));

    const launcherScript = buildOpaqueWorkerLauncherScript();
    assert.ok(launcherScript.includes('kind: "sandbox:worker-host-ready"'));
    assert.ok(launcherScript.includes("new Worker(__workerUrl)"));
    assert.ok(launcherScript.includes('kind: "sandbox:init-port"'));
    assert.ok(launcherScript.includes("__worker.terminate()"));

    const blobHostDoc = buildOpaqueWorkerHostSrcdoc("blob:https://geolibre.test/launcher-1");
    assert.ok(blobHostDoc.includes("script-src blob:"));
    assert.ok(blobHostDoc.includes("worker-src blob:"));
    assert.ok(blobHostDoc.includes("connect-src 'none'"));
    assert.ok(!blobHostDoc.includes("unsafe-inline"));

    assert.throws(() => buildOpaqueWorkerHostSrcdoc(""), /blob:/);
    assert.throws(() => buildOpaqueWorkerHostSrcdoc("https://evil.example/a.js"), /blob:/);

    // Strict guest message validation rejects malformed payloads and unknown RPC methods
    assert.equal(isValidSandboxGuestMessage({ kind: "lifecycle:ready" }), true);
    assert.equal(
      isValidSandboxGuestMessage({ kind: "rpc:request", id: "1", method: "map.getView" }),
      true,
    );
    assert.equal(
      isValidSandboxGuestMessage({ kind: "rpc:request", id: "1", method: "shell.exec" }),
      false,
    );
    assert.equal(
      isValidSandboxGuestMessage({ kind: "rpc:request", id: "", method: "map.getView" }),
      false,
    );
    assert.equal(
      isValidSandboxGuestMessage({
        kind: "rpc:request",
        id: "1",
        method: "map.getView",
        params: [],
      }),
      false,
    );
    assert.equal(isValidSandboxGuestMessage(null), false);
    assert.equal(isValidSandboxGuestMessage("raw"), false);

    // 2. Drive createOpaqueWorkerTransport end-to-end over a real Node MessageChannel
    const prevDocument = globalThis.document;
    const prevWindow = globalThis.window;
    const prevCreateObjectURL = URL.createObjectURL;
    const prevRevokeObjectURL = URL.revokeObjectURL;

    const postedToIframe: Array<{
      msg: unknown;
      targetOrigin: string;
      transfer?: Transferable[];
    }> = [];
    const fakeContentWindow = {
      postMessage(msg: unknown, targetOrigin: string, transfer?: Transferable[]) {
        postedToIframe.push({ msg, targetOrigin, transfer });
      },
    };
    const iframeAttrs = new Map<string, string>();
    const iframeListeners = new Map<string, Set<() => void>>();
    const windowListeners = new Map<string, Set<(ev: MessageEvent) => void>>();
    let removedFromDom = false;
    let revokedUrl: string | null = null;

    const fakeIframe = {
      style: { display: "" },
      srcdoc: "",
      contentWindow: fakeContentWindow,
      setAttribute(name: string, value: string) {
        iframeAttrs.set(name, value);
      },
      addEventListener(type: string, fn: () => void) {
        let set = iframeListeners.get(type);
        if (!set) {
          set = new Set();
          iframeListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        iframeListeners.get(type)?.delete(fn);
      },
      remove() {
        removedFromDom = true;
      },
    };

    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: {
          createElement(tag: string) {
            assert.equal(tag, "iframe");
            return fakeIframe;
          },
          body: { appendChild() {} },
        },
      });
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: {
          addEventListener(type: string, fn: (ev: MessageEvent) => void) {
            let set = windowListeners.get(type);
            if (!set) {
              set = new Set();
              windowListeners.set(type, set);
            }
            set.add(fn);
          },
          removeEventListener(type: string, fn: (ev: MessageEvent) => void) {
            windowListeners.get(type)?.delete(fn);
          },
        },
      });
      URL.createObjectURL = () => "blob:https://geolibre.test/worker-launcher-1";
      URL.revokeObjectURL = (url: string) => {
        revokedUrl = url;
      };

      const emitWindowMessage = (
        origin: string,
        data: unknown,
        source: unknown = fakeContentWindow,
      ) => {
        for (const fn of [...(windowListeners.get("message") ?? [])]) {
          fn({ origin, data, source } as MessageEvent);
        }
      };

      const bundle: ExternalPluginBundle = {
        archiveName: "worker-plugin.zip",
        manifest: {
          id: "opaque-worker-plugin",
          name: "Opaque Worker Plugin",
          version: "1.0.0",
          entry: "index.js",
          runtime: "worker",
          permissions: {
            capabilities: ["mapRead", "ui"],
          },
        },
        entrySource: "module.exports = { activate() {} };",
      };

      const { plugin, host } = createSandboxedExternalPlugin(bundle, "worker");
      const app = createFakeAppApi();
      const activationPromise = plugin.activate(app);

      // Opaque iframe sandbox must NEVER grant allow-same-origin
      assert.equal(iframeAttrs.get("sandbox"), "allow-scripts");

      // Control messages from non-opaque origins are rejected
      emitWindowMessage("https://evil.example", { kind: "sandbox:worker-host-ready" });
      assert.equal(postedToIframe.length, 0);

      // Opaque "null" origin handshake transfers MessagePort2 + workerSource
      emitWindowMessage("null", { kind: "sandbox:worker-host-ready" });
      assert.equal(postedToIframe.length, 1);
      const spawnCall = postedToIframe[0]!;
      assert.equal((spawnCall.msg as { kind: string }).kind, "sandbox:spawn-worker");
      assert.equal(typeof (spawnCall.msg as { workerSource: string }).workerSource, "string");
      assert.equal(spawnCall.transfer?.length, 1);
      const workerPort = spawnCall.transfer![0] as MessagePort;
      assert.ok(workerPort);

      // Collect messages arriving at the worker's MessagePort
      const receivedByWorker: SandboxHostMessage[] = [];
      const nextWorkerMessage = () =>
        new Promise<SandboxHostMessage>((resolve) => {
          const onMsg = (ev: MessageEvent) => {
            workerPort.removeEventListener("message", onMsg);
            resolve(ev.data as SandboxHostMessage);
          };
          workerPort.addEventListener("message", onMsg);
        });
      workerPort.addEventListener("message", (ev: MessageEvent) => {
        receivedByWorker.push(ev.data as SandboxHostMessage);
      });
      workerPort.start();

      // Worker sends lifecycle:ready -> host sends lifecycle:activate over MessageChannel
      const activateMsgPromise = nextWorkerMessage();
      workerPort.postMessage({ kind: "lifecycle:ready" });
      const activateMsg = await activateMsgPromise;
      assert.deepEqual(activateMsg, {
        kind: "lifecycle:activate",
        pluginId: "opaque-worker-plugin",
      });

      // Worker confirms activation
      workerPort.postMessage({ kind: "lifecycle:activate-result", ok: true });
      assert.equal(await activationPromise, true);

      // Allowed RPC round-trip over MessageChannel
      const viewRespPromise = nextWorkerMessage();
      workerPort.postMessage({ kind: "rpc:request", id: "w-1", method: "map.getView" });
      const viewResp = await viewRespPromise;
      assert.equal(viewResp.kind, "rpc:response");
      if (viewResp.kind === "rpc:response") {
        assert.equal(viewResp.ok, true);
        assert.equal((viewResp.result as { zoom: number }).zoom, 10);
      }

      // Disallowed RPC (mapWrite not granted) is rejected cleanly over MessageChannel
      const deniedRespPromise = nextWorkerMessage();
      workerPort.postMessage({
        kind: "rpc:request",
        id: "w-2",
        method: "map.setView",
        params: { view: { center: [0, 0], zoom: 1 } },
      });
      const deniedResp = await deniedRespPromise;
      assert.equal(deniedResp.kind, "rpc:response");
      if (deniedResp.kind === "rpc:response") {
        assert.equal(deniedResp.ok, false);
        assert.match(deniedResp.error ?? "", /mapWrite/);
      }

      // Malformed guest message is silently dropped (no crash, no response)
      workerPort.postMessage({ kind: "rpc:request", id: "bad", method: "exec.arbitrary" });

      // Clean deactivation terminates worker, removes iframe, and revokes launcher blob URL
      plugin.deactivate(app);
      workerPort.close();
      assert.equal(removedFromDom, true);
      assert.equal(revokedUrl, "blob:https://geolibre.test/worker-launcher-1");
      assert.equal(
        postedToIframe.some(
          (p) => (p.msg as { kind?: string }).kind === "sandbox:terminate-worker",
        ),
        true,
      );
      assert.equal(getSandboxedPluginHost("opaque-worker-plugin"), undefined);
      assert.equal(host.getLatestUiTree(), null);

      // 3. Worker crash surfaces error cleanly and terminates transport
      removedFromDom = false;
      postedToIframe.length = 0;
      const crashTransport = createOpaqueWorkerTransport("throw new Error('worker boom');");
      let crashTerminated = false;
      const crashMessages: SandboxGuestMessage[] = [];
      const spawnErrors: string[] = [];
      crashTransport.onMessage((msg) => crashMessages.push(msg));
      crashTransport.onSpawnError?.((error) => spawnErrors.push(error));
      crashTransport.onTerminate?.(() => {
        crashTerminated = true;
      });
      emitWindowMessage("null", { kind: "sandbox:worker-error", error: "worker boom" });
      assert.equal(crashTerminated, false);
      assert.equal(removedFromDom, true);
      assert.deepEqual(spawnErrors, ["worker boom"]);
      assert.deepEqual(crashMessages, []);

      // 4. Launcher stall (never sends sandbox:worker-host-ready) hits activationTimeoutMs and cleans up
      removedFromDom = false;
      revokedUrl = null;
      const stallBundle: ExternalPluginBundle = {
        archiveName: "stall-worker.zip",
        manifest: {
          id: "stalled-worker-plugin",
          name: "Stalled Worker Plugin",
          version: "1.0.0",
          entry: "index.js",
          runtime: "worker",
          permissions: { capabilities: ["mapRead"] },
        },
        entrySource: "module.exports = { activate() {} };",
      };
      const stalled = createSandboxedExternalPlugin(stallBundle, "worker", {
        activationTimeoutMs: 25,
      });
      await assert.rejects(async () => {
        await stalled.plugin.activate(createFakeAppApi());
      }, /timed out/i);
      assert.equal(removedFromDom, true);
      assert.equal(revokedUrl, "blob:https://geolibre.test/worker-launcher-1");
      assert.equal(getSandboxedPluginHost("stalled-worker-plugin"), undefined);

      // 5. Post-activation worker crash invokes onUnexpectedStop so PluginManager can deactivate it
      const unexpectedStops: Array<{ pluginId: string; error?: string }> = [];
      const activeCrashBundle: ExternalPluginBundle = {
        archiveName: "active-crash.zip",
        manifest: {
          id: "active-crash-plugin",
          name: "Active Crash Plugin",
          version: "1.0.0",
          entry: "index.js",
          runtime: "worker",
          permissions: { capabilities: ["mapRead"] },
        },
        entrySource: "module.exports = { activate() {} };",
      };
      postedToIframe.length = 0;
      const activeCrash = createSandboxedExternalPlugin(activeCrashBundle, "worker", {
        onUnexpectedStop(pluginId, _app, error) {
          unexpectedStops.push({ pluginId, error });
        },
      });
      const activePromise = activeCrash.plugin.activate(createFakeAppApi());
      emitWindowMessage("null", { kind: "sandbox:worker-host-ready" });
      const activeWorkerPort = postedToIframe[0]?.transfer?.[0] as MessagePort;
      activeWorkerPort.start();
      activeWorkerPort.postMessage({ kind: "lifecycle:ready" });
      activeWorkerPort.postMessage({ kind: "lifecycle:activate-result", ok: true });
      assert.equal(await activePromise, true);
      emitWindowMessage("null", { kind: "sandbox:worker-error", error: "runtime crash" });
      activeWorkerPort.close();
      assert.equal(unexpectedStops.length, 1);
      assert.equal(unexpectedStops[0]?.pluginId, "active-crash-plugin");
      assert.equal(unexpectedStops[0]?.error, "runtime crash");

      // 6. Pre-ready worker spawn failure (via host-only onSpawnError) falls back once to opaque iframe transport
      const seenModes: string[] = [];
      const fallbackBundle: ExternalPluginBundle = {
        archiveName: "fallback-worker.zip",
        manifest: {
          id: "worker-fallback-plugin",
          name: "Worker Fallback Plugin",
          version: "1.0.0",
          entry: "index.js",
          runtime: "worker",
          permissions: { capabilities: ["mapRead"] },
        },
        entrySource: "module.exports = { activate() {} };",
      };
      const fallback = createSandboxedExternalPlugin(fallbackBundle, "worker", {
        transportFactory(mode) {
          seenModes.push(mode);
          let onMsg: ((msg: SandboxGuestMessage) => void) | null = null;
          return {
            postMessage(msg) {
              if (mode === "iframe" && msg.kind === "lifecycle:activate") {
                queueMicrotask(() => onMsg?.({ kind: "lifecycle:activate-result", ok: true }));
              }
            },
            onMessage(handler) {
              onMsg = handler;
              if (mode === "iframe") {
                queueMicrotask(() => handler({ kind: "lifecycle:ready" }));
              }
            },
            onSpawnError(handler) {
              if (mode === "worker") {
                queueMicrotask(() => handler("SecurityError: nested blob worker blocked"));
              }
            },
            terminate() {},
          };
        },
      });
      assert.equal(await fallback.plugin.activate(createFakeAppApi()), true);
      assert.deepEqual(seenModes, ["worker", "iframe"]);
      fallback.plugin.deactivate(createFakeAppApi());

      // 7. Guest-originated activation failure (even with a forged spawnError property) NEVER re-runs in iframe
      const entryErrorModes: string[] = [];
      const entryErrorPlugin = createSandboxedExternalPlugin(
        {
          ...fallbackBundle,
          manifest: { ...fallbackBundle.manifest, id: "worker-entry-error-plugin" },
        },
        "worker",
        {
          transportFactory(mode) {
            entryErrorModes.push(mode);
            return {
              postMessage() {},
              onMessage(handler) {
                queueMicrotask(() =>
                  handler({
                    kind: "lifecycle:activate-result",
                    ok: false,
                    error: "ReferenceError: badPluginCode is not defined",
                    spawnError: true,
                  } as SandboxGuestMessage),
                );
              },
              terminate() {},
            };
          },
        },
      );
      await assert.rejects(async () => {
        await entryErrorPlugin.plugin.activate(createFakeAppApi());
      }, /badPluginCode/);
      assert.deepEqual(entryErrorModes, ["worker"]);

      // 8. Silent worker stall before lifecycle:ready falls back to iframe on activation timeout
      const timeoutFallbackModes: string[] = [];
      const timeoutFallback = createSandboxedExternalPlugin(
        {
          ...fallbackBundle,
          manifest: { ...fallbackBundle.manifest, id: "worker-timeout-fallback-plugin" },
        },
        "worker",
        {
          activationTimeoutMs: 25,
          transportFactory(mode) {
            timeoutFallbackModes.push(mode);
            let onMsg: ((msg: SandboxGuestMessage) => void) | null = null;
            return {
              postMessage(msg) {
                if (mode === "iframe" && msg.kind === "lifecycle:activate") {
                  queueMicrotask(() => onMsg?.({ kind: "lifecycle:activate-result", ok: true }));
                }
              },
              onMessage(handler) {
                onMsg = handler;
                if (mode === "iframe") {
                  queueMicrotask(() => handler({ kind: "lifecycle:ready" }));
                }
              },
              terminate() {},
            };
          },
        },
      );
      assert.equal(await timeoutFallback.plugin.activate(createFakeAppApi()), true);
      assert.deepEqual(timeoutFallbackModes, ["worker", "iframe"]);
      timeoutFallback.plugin.deactivate(createFakeAppApi());
    } finally {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: prevDocument,
      });
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: prevWindow,
      });
      URL.createObjectURL = prevCreateObjectURL;
      URL.revokeObjectURL = prevRevokeObjectURL;
    }
  });
});

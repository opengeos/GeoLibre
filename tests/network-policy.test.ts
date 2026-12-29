import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  DEFAULT_NETWORK_POLICY,
  NetworkBlockedError,
  assertNetworkAllowed,
  bridgeNetworkPolicyToServiceWorker,
  getBlockedRequests,
  getNetworkPolicy,
  guardNativeFetch,
  installNetworkPolicyInterceptors,
  isRequestAllowed,
  normalizeOrigins,
  resetNetworkPolicyForTests,
  resolveNetworkPolicy,
  serviceWorkerPolicyMessage,
  setNetworkPolicy,
  setNetworkPolicyPending,
  strictOfflineCspContent,
  type NetworkPolicy,
} from "../apps/geolibre-desktop/src/lib/network-policy";
import {
  isMapRequestAllowed,
  setMapRequestFilter,
  withMapRequestFilter,
  BLOCKED_REQUEST_URL,
} from "../packages/map/src/request-policy";
import { parseDeploymentPolicy } from "../apps/geolibre-desktop/src/lib/deployment-policy";
import { normalizeDesktopSettings } from "../apps/geolibre-desktop/src/hooks/useDesktopSettings";

const PAGE = "https://app.example.test/index.html";
const STRICT: NetworkPolicy = { mode: "strict-offline", allowedOrigins: [], source: "settings" };
const STRICT_ALLOW: NetworkPolicy = {
  mode: "strict-offline",
  allowedOrigins: ["https://tiles.example.com"],
  source: "deployment",
};

describe("network policy: allow/deny matrix", () => {
  it("online mode allows everything", () => {
    assert.equal(
      isRequestAllowed("https://tile.openstreetmap.org/1/1/1.png", DEFAULT_NETWORK_POLICY, PAGE),
      true,
    );
  });

  it("strict mode keeps same-origin, loopback and local schemes", () => {
    for (const url of [
      "/assets/app.js",
      "https://app.example.test/deployment.json",
      "http://127.0.0.1:8765/health",
      "http://localhost:5173/x",
      "http://[::1]:8765/health",
      "ws://127.0.0.1:8765/socket",
      "http://asset.localhost/tiles/1.pmtiles",
      "tauri://localhost/index.html",
      "blob:https://app.example.test/abc",
      "data:application/json,{}",
      "mbtiles://layer/1/2/3",
      "local-pmtiles://file/1/2/3",
    ]) {
      assert.equal(isRequestAllowed(url, STRICT, PAGE), true, url);
    }
  });

  it("strict mode refuses every other host, including 127.0.0.1 look-alikes", () => {
    for (const url of [
      "https://tile.openstreetmap.org/1/1/1.png",
      "https://api.github.com/repos/x/releases",
      "wss://relay.example.com",
      "http://127.0.0.1.evil.example/x",
      "https://localhost.evil.example/x",
      "https://app.example.test.evil.example/x",
    ]) {
      assert.equal(isRequestAllowed(url, STRICT, PAGE), false, url);
    }
  });

  it("the deployment allowlist opens exactly those origins (ws shares the https entry)", () => {
    assert.equal(isRequestAllowed("https://tiles.example.com/1/2/3.pbf", STRICT_ALLOW, PAGE), true);
    assert.equal(isRequestAllowed("wss://tiles.example.com/live", STRICT_ALLOW, PAGE), true);
    assert.equal(isRequestAllowed("https://tiles.example.com:8443/x", STRICT_ALLOW, PAGE), false);
    assert.equal(isRequestAllowed("https://other.example.com/x", STRICT_ALLOW, PAGE), false);
  });

  it("normalizeOrigins keeps bare origins and drops junk", () => {
    assert.deepEqual(
      normalizeOrigins([
        "https://a.example/path?x=1",
        "https://a.example",
        "not a url",
        "https://b.example:8443",
      ]),
      ["https://a.example", "https://b.example:8443"],
    );
  });
});

describe("network policy: resolution", () => {
  it("deployment mode wins over the user setting", () => {
    const policy = resolveNetworkPolicy({
      deployment: { mode: "online" },
      settingsStrictOffline: true,
    });
    assert.deepEqual(policy, { mode: "online", allowedOrigins: [], source: "deployment" });
  });

  it("without a deployment mode the setting decides", () => {
    assert.equal(resolveNetworkPolicy({ settingsStrictOffline: true }).mode, "strict-offline");
    assert.equal(resolveNetworkPolicy({ settingsStrictOffline: false }).mode, "online");
    assert.equal(resolveNetworkPolicy({}).source, "default");
  });

  it("deployment.json accepts the network section and rejects wildcards", () => {
    const good = parseDeploymentPolicy(
      JSON.stringify({
        version: 1,
        network: { mode: "strict-offline", allowedOrigins: ["https://t.example"] },
      }),
    );
    assert.deepEqual(good?.network, {
      mode: "strict-offline",
      allowedOrigins: ["https://t.example"],
    });
    const warn = console.warn;
    console.warn = () => undefined;
    try {
      const bad = parseDeploymentPolicy(
        JSON.stringify({ version: 1, network: { mode: "strict-offline", allowedOrigins: ["*"] } }),
      );
      assert.equal(bad?.network, undefined);
    } finally {
      console.warn = warn;
    }
  });

  it("desktop settings carry the toggle and default it off", () => {
    assert.equal(normalizeDesktopSettings({}).network.strictOffline, false);
    assert.equal(
      normalizeDesktopSettings({ network: { strictOffline: true } }).network.strictOffline,
      true,
    );
    assert.equal(
      normalizeDesktopSettings({ network: { strictOffline: "yes" } }).network.strictOffline,
      false,
    );
  });
});

describe("network policy: enforcement", () => {
  beforeEach(() => resetNetworkPolicyForTests());
  afterEach(() => resetNetworkPolicyForTests());

  it("assertNetworkAllowed throws a NetworkBlockedError and records the host", () => {
    setNetworkPolicy(STRICT);
    assert.throws(
      () => assertNetworkAllowed("https://api.example.com/v1?token=secret", "native"),
      (error: unknown) => error instanceof NetworkBlockedError && !error.message.includes("secret"),
    );
    assert.equal(getBlockedRequests().length, 1);
    assert.equal(getBlockedRequests()[0].host, "api.example.com");
    assert.equal(getBlockedRequests()[0].url.includes("token"), false);
    assertNetworkAllowed("http://127.0.0.1:8765/health");
    assert.equal(getBlockedRequests().length, 1);
  });

  it("guardNativeFetch rejects before calling the transport", async () => {
    setNetworkPolicy(STRICT);
    let calls = 0;
    const guarded = guardNativeFetch(async (_input: RequestInfo | URL) => {
      calls += 1;
      return "ok";
    });
    await assert.rejects(guarded("https://example.com/x"), NetworkBlockedError);
    assert.equal(calls, 0);
    assert.equal(await guarded("http://127.0.0.1:8765/health"), "ok");
    assert.equal(calls, 1);
  });

  it("the webview interceptors block fetch, XHR, WebSocket, EventSource and sendBeacon", async () => {
    setNetworkPolicy(STRICT);
    const seen: string[] = [];
    class FakeXhr {
      open(_method: string, url: string) {
        seen.push(`xhr ${url}`);
      }
    }
    class FakeWs {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      constructor(url: string | URL, _protocols?: string | string[]) {
        seen.push(`ws ${String(url)}`);
      }
    }
    class FakeEs {
      constructor(url: string | URL) {
        seen.push(`es ${String(url)}`);
      }
    }
    const win = {
      fetch: async (input: RequestInfo | URL) => {
        seen.push(`fetch ${typeof input === "string" ? input : (input as URL).href}`);
        return new Response("ok");
      },
      XMLHttpRequest: FakeXhr as unknown as typeof XMLHttpRequest,
      WebSocket: FakeWs as unknown as typeof WebSocket,
      EventSource: FakeEs as unknown as typeof EventSource,
      navigator: {
        sendBeacon: (url: string | URL) => {
          seen.push(`beacon ${String(url)}`);
          return true;
        },
      },
      location: { href: PAGE },
    };
    const uninstall = installNetworkPolicyInterceptors(win);

    await assert.rejects(
      win.fetch("https://tile.openstreetmap.org/1/1/1.png"),
      NetworkBlockedError,
    );
    assert.equal((await win.fetch("http://127.0.0.1:8765/health")).ok, true);
    assert.equal((await win.fetch("/deployment.json")).ok, true);
    assert.throws(
      () => new win.XMLHttpRequest().open("GET", "https://example.com/x"),
      NetworkBlockedError,
    );
    new win.XMLHttpRequest().open("GET", "/local");
    assert.throws(() => new win.WebSocket("wss://relay.example.com"), NetworkBlockedError);
    new win.WebSocket("ws://127.0.0.1:1234");
    assert.equal(win.WebSocket.OPEN, 1);
    assert.throws(() => new win.EventSource("https://example.com/events"), NetworkBlockedError);
    assert.equal(win.navigator.sendBeacon("https://telemetry.example.com/x"), false);
    assert.equal(win.navigator.sendBeacon("/local-beacon"), true);

    assert.deepEqual(seen, [
      "fetch http://127.0.0.1:8765/health",
      "fetch /deployment.json",
      "xhr /local",
      "ws ws://127.0.0.1:1234",
      "beacon /local-beacon",
    ]);
    assert.equal(getBlockedRequests().length, 5);
    assert.deepEqual(
      getBlockedRequests().map((entry) => entry.kind),
      ["fetch", "xhr", "websocket", "eventsource", "beacon"],
    );

    // Flipping to online needs no reinstall.
    setNetworkPolicy(DEFAULT_NETWORK_POLICY);
    assert.equal((await win.fetch("https://tile.openstreetmap.org/1/1/1.png")).ok, true);
    uninstall();
  });

  it("cross-origin fetches issued before deployment.json answers wait for it", async () => {
    const seen: string[] = [];
    const win = {
      fetch: async (input: RequestInfo | URL) => {
        seen.push(String(input));
        return new Response("ok");
      },
      location: { href: PAGE },
    };
    const uninstall = installNetworkPolicyInterceptors(win);
    let resolvePolicy!: () => void;
    setNetworkPolicyPending(
      new Promise<void>((resolve) => {
        resolvePolicy = () => {
          setNetworkPolicy(STRICT);
          resolve();
        };
      }),
    );
    const pending = win.fetch("https://tile.openstreetmap.org/1/1/1.png");
    const local = await win.fetch("/deployment.json");
    assert.equal(local.ok, true);
    assert.deepEqual(seen, ["/deployment.json"]);
    resolvePolicy();
    await assert.rejects(pending, NetworkBlockedError);
    assert.deepEqual(seen, ["/deployment.json"]);
    uninstall();
  });

  it("MapLibre requests are rewritten to an empty data URL when refused", () => {
    setNetworkPolicy(STRICT);
    setMapRequestFilter((url) => isRequestAllowed(url, getNetworkPolicy(), PAGE));
    try {
      const transform = withMapRequestFilter((url) => ({ url, headers: { "x-test": "1" } }));
      assert.deepEqual(transform("https://tiles.example.com/1/2/3.pbf", "Tile"), {
        url: BLOCKED_REQUEST_URL,
      });
      assert.deepEqual(transform("http://127.0.0.1:8765/tiles/1/2/3.pbf", "Tile"), {
        url: "http://127.0.0.1:8765/tiles/1/2/3.pbf",
        headers: { "x-test": "1" },
      });
      assert.equal(isMapRequestAllowed("mbtiles://layer/1/2/3"), true);
    } finally {
      setMapRequestFilter(null);
    }
    assert.equal(isMapRequestAllowed("https://tiles.example.com/1/2/3.pbf"), true);
  });

  it("the service worker gets the policy on install, on change and on controllerchange", () => {
    const posted: unknown[] = [];
    const listeners = new Map<string, () => void>();
    const container = {
      controller: { postMessage: (message: unknown) => posted.push(message) },
      addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
    } as unknown as ServiceWorkerContainer;
    const unbridge = bridgeNetworkPolicyToServiceWorker(container);
    setNetworkPolicy(STRICT_ALLOW);
    listeners.get("controllerchange")?.();
    unbridge();
    setNetworkPolicy(STRICT);
    assert.deepEqual(posted, [
      serviceWorkerPolicyMessage(DEFAULT_NETWORK_POLICY),
      serviceWorkerPolicyMessage(STRICT_ALLOW),
      serviceWorkerPolicyMessage(STRICT_ALLOW),
    ]);
    assert.deepEqual(posted[1], {
      type: "geolibre:network-policy",
      mode: "strict-offline",
      allowedOrigins: ["https://tiles.example.com"],
    });
    assert.equal(listeners.size, 0);
  });

  it("the runtime CSP sets only fetch directives and includes the allowlist", () => {
    const csp = strictOfflineCspContent(STRICT_ALLOW);
    const directives = csp.split("; ").map((part) => part.split(" ")[0]);
    assert.deepEqual(directives, [
      "connect-src",
      "img-src",
      "media-src",
      "font-src",
      "frame-src",
      "worker-src",
      "child-src",
    ]);
    assert.equal(csp.includes("default-src"), false);
    assert.equal(csp.includes("script-src"), false);
    for (const part of csp.split("; ")) {
      assert.ok(part.includes("'self'") && part.includes("http://127.0.0.1:*"), part);
      assert.ok(part.includes("https://tiles.example.com"), part);
      assert.ok(part.includes("http://*.localhost"), part);
    }
  });
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import vm from "node:vm";
import {
  DEFAULT_NETWORK_POLICY,
  NETWORK_MODES,
  NetworkBlockedError,
  assertNetworkAllowed,
  bridgeNetworkPolicyToServiceWorker,
  getBlockedRequests,
  getNetworkPolicy,
  guardNativeFetch,
  installNetworkPolicyInterceptors,
  isNetworkBlockedError,
  isRequestAllowed,
  normalizeHosts,
  normalizeOrigins,
  resetNetworkPolicyForTests,
  resolveNetworkPolicy,
  serviceWorkerPolicyMessage,
  setNetworkPolicy,
  setNetworkPolicyPending,
  strictOfflineCspContent,
  subscribeNetworkPolicy,
  type NetworkPolicy,
  nativeNetworkPolicyPayload,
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
    assert.deepEqual(policy, {
      mode: "online",
      allowedOrigins: [],
      source: "deployment",
      remoteDatasetHosts: [],
    });
  });

  it("database hosts are carried only when the deployment lists them", () => {
    // Absent: the sidecar keeps its build default; the key is not even present.
    assert.equal(
      "databaseHosts" in resolveNetworkPolicy({ deployment: { mode: "online" } }),
      false,
    );
    assert.equal("databaseHosts" in resolveNetworkPolicy({ settingsStrictOffline: true }), false);
    // Present: trimmed, lower-cased, de-duplicated; an empty list stays an empty list (disabled).
    assert.deepEqual(
      resolveNetworkPolicy({
        deployment: {
          mode: "institutional",
          databaseHosts: [" DB.example.com:5432 ", "db.example.com:5432", "*"],
        },
      }).databaseHosts,
      ["db.example.com:5432", "*"],
    );
    assert.deepEqual(resolveNetworkPolicy({ deployment: { databaseHosts: [] } }).databaseHosts, []);
    resetNetworkPolicyForTests();
    try {
      let notified = 0;
      const unsubscribe = subscribeNetworkPolicy(() => {
        notified += 1;
      });
      const base: NetworkPolicy = { mode: "online", allowedOrigins: [], source: "deployment" };
      setNetworkPolicy({ ...base, databaseHosts: ["db.example.com:5432"] });
      setNetworkPolicy({ ...base, databaseHosts: ["db.example.com:5432"] });
      setNetworkPolicy({ ...base, databaseHosts: [] });
      setNetworkPolicy({ ...base });
      unsubscribe();
      // Set, unchanged (no notice), narrowed to empty, then removed: three changes.
      assert.equal(notified, 3);
      assert.equal(getNetworkPolicy().databaseHosts, undefined);
    } finally {
      resetNetworkPolicyForTests();
    }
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
      assert.ok(part.includes("https://[::1]:*") && part.includes("wss://[::1]:*"), part);
    }
  });

  it("the runtime CSP names every local protocol the request matcher treats as local", () => {
    // tauri.conf.json allows these in connect-src/img-src; on macOS and Linux
    // they are served as <scheme>://localhost, so a meta CSP that omits a
    // scheme would refuse local MBTiles, PMTiles, COG and LiDAR reads.
    const csp = strictOfflineCspContent(STRICT_ALLOW);
    for (const scheme of [
      "mbtiles:",
      "local-pmtiles:",
      "local-cog:",
      "local-lidar:",
      "local-vector:",
      "local-media:",
      "tauri:",
      "ipc:",
      "asset:",
    ]) {
      for (const part of csp.split("; ")) {
        assert.ok(part.split(" ").includes(scheme), `${scheme} in ${part.split(" ")[0]}`);
      }
      assert.equal(isRequestAllowed(`${scheme}//localhost/x`, STRICT_ALLOW, PAGE), true, scheme);
    }
    for (const scheme of ["javascript:", "about:", "file:"]) {
      assert.equal(csp.includes(scheme), false, scheme);
    }
  });
});

// --- institutional mode ------------------------------------------------------------

const INSTITUTIONAL: NetworkPolicy = {
  mode: "institutional",
  allowedOrigins: ["http://gis.lan.example.com:8080", "http://192.168.1.10:8080"],
  source: "deployment",
  remoteDatasetHosts: ["data.example.com", "*.s3.amazonaws.com"],
};

describe("network policy: institutional mode", () => {
  beforeEach(() => resetNetworkPolicyForTests());
  afterEach(() => resetNetworkPolicyForTests());

  it("allows the public internet, the page, loopback, local schemes and listed origins", () => {
    for (const url of [
      "https://tile.openstreetmap.org/1/1/1.png",
      "https://example.com/wfs?service=WFS",
      "wss://relay.example.com/socket",
      "http://127.0.0.1:8765/health",
      "http://127.0.0.2:9000/x",
      "http://[::1]:8765/health",
      "http://mbtiles.localhost/1/2/3",
      "/deployment.json",
      `${PAGE}?x=1`,
      "http://gis.lan.example.com:8080/wms",
      "ws://gis.lan.example.com:8080/live",
      "http://192.168.1.10:8080/arcgis/rest", // a listed LAN origin
      "blob:https://app.example.test/abc",
      "data:text/plain,hi",
      "mbtiles://layer/1/2/3",
    ]) {
      assert.equal(isRequestAllowed(url, INSTITUTIONAL, PAGE), true, url);
    }
  });

  it("refuses private, link-local, metadata, CGNAT, local-name and single-label hosts", () => {
    for (const url of [
      "http://10.0.0.5/x",
      "http://192.168.1.10/arcgis/rest", // the listed origin is :8080; this is another origin
      "https://192.168.1.10:8080/arcgis/rest",
      "http://172.16.0.1/x",
      "http://172.31.255.254/x",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/x",
      "http://0.0.0.0:8765/x",
      "http://[fe80::1]/x",
      "http://[fd00::1]/x",
      "http://[::ffff:10.0.0.1]/x",
      "http://[2002:0a00:0001::1]/x",
      "http://printer.local/x",
      "http://wiki.internal/x",
      "http://nas.home.arpa/x",
      "http://gis-server/x",
      "http://10.0.0.5.nip.io/x",
      "wss://relay.lan/x",
    ]) {
      assert.equal(isRequestAllowed(url, INSTITUTIONAL, PAGE), false, url);
    }
    // Strict offline refuses the public internet too; online refuses nothing.
    assert.equal(isRequestAllowed("http://10.0.0.5/x", STRICT, PAGE), false);
    assert.equal(isRequestAllowed("https://example.com/x", STRICT, PAGE), false);
    assert.equal(isRequestAllowed("http://10.0.0.5/x", DEFAULT_NETWORK_POLICY, PAGE), true);
  });

  it("only the deployment can select institutional mode; dataset hosts are normalised", () => {
    const policy = resolveNetworkPolicy({
      deployment: {
        mode: "institutional",
        remoteDatasetHosts: [" Data.Example.com ", "*.s3.amazonaws.com", "data.example.com", " "],
      },
      settingsStrictOffline: true,
    });
    assert.deepEqual(policy, {
      mode: "institutional",
      allowedOrigins: [],
      source: "deployment",
      remoteDatasetHosts: ["data.example.com", "*.s3.amazonaws.com"],
    });
    assert.equal(resolveNetworkPolicy({ settingsStrictOffline: true }).mode, "strict-offline");
    assert.deepEqual(normalizeHosts(undefined), []);
    assert.ok(NETWORK_MODES.includes("institutional"));
  });

  it("a change of dataset hosts alone is a policy change", () => {
    let changes = 0;
    const unsubscribe = subscribeNetworkPolicy(() => {
      changes += 1;
    });
    setNetworkPolicy(INSTITUTIONAL);
    setNetworkPolicy({
      ...INSTITUTIONAL,
      remoteDatasetHosts: [...INSTITUTIONAL.remoteDatasetHosts!],
    });
    setNetworkPolicy({ ...INSTITUTIONAL, remoteDatasetHosts: ["other.example.com"] });
    unsubscribe();
    assert.equal(changes, 2);
    assert.deepEqual(getNetworkPolicy().remoteDatasetHosts, ["other.example.com"]);
  });

  it("refusals carry the institutional code and message", async () => {
    setNetworkPolicy(INSTITUTIONAL);
    assert.throws(
      () => assertNetworkAllowed("http://192.168.1.10/arcgis/rest?token=secret", "native"),
      (error: unknown) =>
        error instanceof NetworkBlockedError &&
        error.code === "institutional" &&
        error.message.includes("institutional network policy") &&
        !error.message.includes("secret"),
    );
    assertNetworkAllowed("https://example.com/x");
    assertNetworkAllowed("http://gis.lan.example.com:8080/wms");
    assert.equal(getBlockedRequests().length, 1);
    assert.equal(getBlockedRequests()[0].host, "192.168.1.10");
    assert.equal(isNetworkBlockedError({ code: "institutional" }), true);
    assert.equal(isNetworkBlockedError({ code: "strict-offline" }), true);
    assert.equal(isNetworkBlockedError(new Error("x")), false);

    const seen: string[] = [];
    const win = {
      fetch: async (input: RequestInfo | URL) => {
        seen.push(String(input));
        return new Response("ok");
      },
      location: { href: PAGE },
    };
    const uninstall = installNetworkPolicyInterceptors(win);
    await assert.rejects(
      win.fetch("http://169.254.169.254/latest/meta-data/"),
      (error: unknown) => isNetworkBlockedError(error) && error.code === "institutional",
    );
    assert.equal((await win.fetch("https://tile.openstreetmap.org/1/1/1.png")).ok, true);
    assert.deepEqual(seen, ["https://tile.openstreetmap.org/1/1/1.png"]);
    uninstall();

    assert.deepEqual(serviceWorkerPolicyMessage(INSTITUTIONAL), {
      type: "geolibre:network-policy",
      mode: "institutional",
      allowedOrigins: ["http://gis.lan.example.com:8080", "http://192.168.1.10:8080"],
    });
  });

  it("the service worker script enforces institutional mode for element loads", async () => {
    const code = readFileSync(
      new URL("../apps/geolibre-desktop/public/sw-network-policy.js", import.meta.url),
      "utf8",
    );
    const listeners = new Map<string, (event: unknown) => void>();
    const sandbox = {
      self: {
        location: { origin: "https://app.example.test" },
        addEventListener: (type: string, listener: (event: unknown) => void) =>
          listeners.set(type, listener),
      },
      caches: {
        open: async () => ({ match: async () => undefined, put: async () => undefined }),
      },
      Response,
      URL,
      fetch: async () => new Response("network"),
      console,
    };
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const send = async (mode: string, allowedOrigins: string[]) => {
      let waited: Promise<unknown> | undefined;
      listeners.get("message")?.({
        data: { type: "geolibre:network-policy", mode, allowedOrigins },
        waitUntil: (promise: Promise<unknown>) => {
          waited = promise;
        },
      });
      await waited;
    };
    const decide = (url: string): Promise<Response> | undefined => {
      let out: Promise<Response> | undefined;
      listeners.get("fetch")?.({
        request: { url },
        respondWith: (response: Response | Promise<Response>) => {
          out = Promise.resolve(response);
        },
      });
      return out;
    };

    await send("institutional", ["http://gis.lan.example.com:8080"]);
    for (const url of [
      "https://tile.openstreetmap.org/1/1/1.png",
      "https://app.example.test/assets/app.js",
      "http://127.0.0.1:8765/health",
      "http://gis.lan.example.com:8080/wms",
      "blob:https://app.example.test/abc",
    ]) {
      assert.equal(decide(url), undefined, url);
    }
    for (const url of [
      "http://192.168.1.10/x.png",
      "http://169.254.169.254/latest/meta-data/",
      "http://[fe80::1]/x",
      "http://printer.local/x",
      "http://gis-server/x",
      "http://100.64.0.1/x",
    ]) {
      const response = await decide(url);
      assert.ok(response, url);
      assert.equal(response.status, 503, url);
      assert.equal(response.headers.get("x-geolibre-network-policy"), "institutional", url);
    }

    await send("strict-offline", []);
    const strict = await decide("https://tile.openstreetmap.org/1/1/1.png");
    assert.equal(strict?.status, 503);
    assert.equal(strict?.headers.get("x-geolibre-network-policy"), "strict-offline");
    await send("online", []);
    assert.equal(decide("http://192.168.1.10/x.png"), undefined);
  });
});

describe("network policy: protocols that open sockets elsewhere", () => {
  const STRICT = { mode: "strict-offline", allowedOrigins: [], source: "deployment" } as const;
  const INSTITUTIONAL = {
    mode: "institutional",
    allowedOrigins: [],
    source: "deployment",
  } as const;
  const PAGE_URL = "https://app.example.org/";

  it("refuses the signed S3 protocol and cloud object stores in strict offline mode only", () => {
    for (const url of [
      "geolibre-s3://localhost/object/abc/scene.tif",
      "http://geolibre-s3.localhost/object/abc/scene.tif",
      "s3://bucket/path/data.parquet",
      "gs://bucket/data.parquet",
      "az://container/data.parquet",
      "abfss://container@account.dfs.core.windows.net/x",
    ]) {
      assert.equal(isRequestAllowed(url, STRICT as never, PAGE_URL), false, url);
      assert.equal(isRequestAllowed(url, INSTITUTIONAL as never, PAGE_URL), true, url);
      assert.equal(isRequestAllowed(url, DEFAULT_NETWORK_POLICY, PAGE_URL), true, url);
    }
    // The app's other local protocols are still local.
    assert.equal(isRequestAllowed("local-pmtiles://localhost/x", STRICT as never, PAGE_URL), true);
    assert.equal(isRequestAllowed("http://mbtiles.localhost/x", STRICT as never, PAGE_URL), true);
  });
});

describe("network policy: desktop process mirror", () => {
  it("hands the mode and a copy of the allowed origins to set_network_policy", () => {
    const origins = ["https://tiles.example.com"];
    const payload = nativeNetworkPolicyPayload({
      mode: "strict-offline",
      allowedOrigins: origins,
      source: "deployment",
    });
    assert.deepEqual(payload, { mode: "strict-offline", allowedOrigins: origins });
    assert.notEqual(payload.allowedOrigins, origins);
    assert.deepEqual(nativeNetworkPolicyPayload(DEFAULT_NETWORK_POLICY), {
      mode: "online",
      allowedOrigins: [],
    });
  });
});

describe("network policy: origin matcher edge cases", () => {
  const STRICT = {
    mode: "strict-offline",
    allowedOrigins: ["https://tiles.example.com"],
    source: "deployment",
  } as const;
  const PAGE_URL = "https://app.example.org/";

  it("ignores userinfo and letter case, which never change the socket a request opens", () => {
    assert.equal(
      isRequestAllowed(
        "https://user:secret@tiles.example.com/z/x/y.png",
        STRICT as never,
        PAGE_URL,
      ),
      true,
    );
    assert.equal(
      isRequestAllowed("HTTPS://TILES.EXAMPLE.COM/z/x/y.png", STRICT as never, PAGE_URL),
      true,
    );
    assert.equal(
      isRequestAllowed("https://tiles.example.com:443/z/x/y.png", STRICT as never, PAGE_URL),
      true,
    );
  });

  it("fails closed on a trailing-dot host and on a different port", () => {
    assert.equal(
      isRequestAllowed("https://tiles.example.com./z/x/y.png", STRICT as never, PAGE_URL),
      false,
    );
    assert.equal(
      isRequestAllowed("https://tiles.example.com:8443/z/x/y.png", STRICT as never, PAGE_URL),
      false,
    );
    assert.equal(
      isRequestAllowed(
        "https://evil.example.com/?u=https://tiles.example.com",
        STRICT as never,
        PAGE_URL,
      ),
      false,
    );
  });
});

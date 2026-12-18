import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

// diagnostics.ts reads localStorage at import time, so the window stub must
// be installed before the module is loaded; hence the dynamic import below.
const storage = new Map<string, string>();
(globalThis as { window?: unknown }).window = {
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  },
  // Stubs so installDiagnosticsCapture (which patches window.fetch and adds
  // window error listeners) can run under node --test.
  fetch: (() => Promise.resolve(new Response())) as typeof fetch,
  addEventListener: () => {},
  removeEventListener: () => {},
};

type DiagnosticsModule = typeof import("../apps/geolibre-desktop/src/lib/diagnostics");
let appendDiagnostic: DiagnosticsModule["appendDiagnostic"];
let clearDiagnostics: DiagnosticsModule["clearDiagnostics"];
let getDiagnosticsSnapshot: DiagnosticsModule["getDiagnosticsSnapshot"];
let setCaptureNetworkInfo: DiagnosticsModule["setCaptureNetworkInfo"];
let installDiagnosticsCapture: DiagnosticsModule["installDiagnosticsCapture"];
let EXPECTED_STATUS_HEADER: DiagnosticsModule["EXPECTED_STATUS_HEADER"];
let OPTIONAL_RESOURCE_HEADER: DiagnosticsModule["OPTIONAL_RESOURCE_HEADER"];

it("isolates rejected promises returned by diagnostic observers", async () => {
  const { subscribeDiagnostics } = await import("../apps/geolibre-desktop/src/lib/diagnostics");
  const stop = subscribeDiagnostics(async () => {
    throw new Error("observer failed");
  });
  try {
    appendDiagnostic({ category: "network", level: "error", message: "Recorded outcome" });
    await nextTurn();
    assert.equal(
      getDiagnosticsSnapshot().records.some((record) => record.message === "Recorded outcome"),
      true,
    );
  } finally {
    stop();
  }
});

before(async () => {
  ({
    appendDiagnostic,
    clearDiagnostics,
    getDiagnosticsSnapshot,
    setCaptureNetworkInfo,
    installDiagnosticsCapture,
    OPTIONAL_RESOURCE_HEADER,
    EXPECTED_STATUS_HEADER,
  } = await import("../apps/geolibre-desktop/src/lib/diagnostics"));
});

// Intentionally duplicated from diagnostics.ts: the key is a persistence
// contract with users' localStorage, so an accidental rename in the source
// should fail this test rather than be silently mirrored by an import.
const CAPTURE_NETWORK_INFO_STORAGE_KEY = "geolibre.diagnostics.captureNetworkInfo";

describe("diagnostics network info capture", () => {
  beforeEach(() => {
    setCaptureNetworkInfo(false);
    clearDiagnostics();
    storage.clear();
  });

  it("drops info-level network entries by default", () => {
    appendDiagnostic({
      category: "network",
      level: "info",
      message: "GET 200 OK",
    });
    assert.equal(getDiagnosticsSnapshot().totalCount, 0);
    assert.equal(getDiagnosticsSnapshot().networkCount, 0);
  });

  it("keeps error-level network entries by default", () => {
    appendDiagnostic({
      category: "network",
      level: "error",
      message: "GET 500 Internal Server Error",
    });
    const snapshot = getDiagnosticsSnapshot();
    assert.equal(snapshot.totalCount, 1);
    assert.equal(snapshot.networkCount, 1);
    assert.equal(snapshot.errorCount, 1);
  });

  it("keeps warning-level network entries even when capture is off", () => {
    appendDiagnostic({
      category: "network",
      level: "warning",
      message: "GET 301 Moved Permanently",
    });
    const snapshot = getDiagnosticsSnapshot();
    assert.equal(snapshot.totalCount, 1);
    assert.equal(snapshot.networkCount, 1);
    assert.equal(snapshot.warningCount, 1);
  });

  it("redacts sensitive query params from a URL embedded in the detail", () => {
    appendDiagnostic({
      category: "network",
      level: "error",
      message: "GET fetch_url_bytes failed (network)",
      // A native reqwest error embeds the full request URL, including secrets.
      detail:
        "error sending request for url (https://tiles.example.com/1/2/3.png?api_key=SECRET123): connection refused",
    });
    const [record] = getDiagnosticsSnapshot().records;
    // The param value is replaced with the REDACTED marker (URL-encoded in the
    // query string); the important guarantee is the secret no longer appears.
    assert.ok(record.detail?.includes("REDACTED"));
    assert.ok(!record.detail?.includes("SECRET123"));
  });

  it("redacts SigV4 presigned S3 URLs, including the session token", () => {
    appendDiagnostic({
      category: "network",
      level: "error",
      message: "GET failed",
      url: "https://b.s3.amazonaws.com/k.tif?X-Amz-Credential=ASIAKEY%2F20260101&X-Amz-Security-Token=SESSIONTOKEN&X-Amz-Signature=SIGNATURE",
    });
    const [record] = getDiagnosticsSnapshot().records;
    assert.ok(record.url?.startsWith("https://b.s3.amazonaws.com/k.tif?"));
    for (const secret of ["ASIAKEY", "SESSIONTOKEN", "SIGNATURE"]) {
      assert.ok(!record.url?.includes(secret), secret);
    }
  });

  it("redacts signed GCS parameters from URLs and embedded error text", () => {
    const url =
      "https://storage.googleapis.com/bucket/data.json?X-Goog-Credential=GCS_ACCOUNT&X-Goog-Signature=GCS_SIGNATURE&safe=visible";
    appendDiagnostic({
      category: "network",
      level: "error",
      url,
      message: `GET ${url}`,
      detail: `Failed (${url})`,
    });
    const [record] = getDiagnosticsSnapshot().records;
    const serialized = JSON.stringify(record);
    assert.doesNotMatch(serialized, /GCS_ACCOUNT|GCS_SIGNATURE/);
    assert.match(serialized, /REDACTED/);
    assert.ok(record.url?.includes("safe=visible"));
  });

  it("removes OAuth secrets from callback URLs and embedded diagnostic text", () => {
    appendDiagnostic({
      category: "runtime",
      level: "error",
      message:
        "Deep link failed (org.geolibre.desktop:/oauth/callback?code=CALLBACK_CODE&state=CALLBACK_STATE&iss=https%3A%2F%2Fshare.geolibre.app)",
      detail:
        "Exchange failed for https://share.geolibre.app/oauth/token?code_verifier=PKCE_SECRET&refresh_token=REFRESH_SECRET&safe=visible",
      source: "org.geolibre.desktop:/oauth/callback?code=SOURCE_CODE",
      url: "org.geolibre.desktop:/oauth/callback?code=URL_CODE&state=URL_STATE",
    });
    const [record] = getDiagnosticsSnapshot().records;
    const exported = JSON.stringify(record);
    for (const secret of [
      "CALLBACK_CODE",
      "CALLBACK_STATE",
      "PKCE_SECRET",
      "REFRESH_SECRET",
      "SOURCE_CODE",
      "URL_CODE",
      "URL_STATE",
    ]) {
      assert.ok(!exported.includes(secret), `${secret} escaped redaction`);
    }
    assert.ok(record.message.includes("org.geolibre.desktop:/oauth/callback"));
    assert.ok(record.detail?.includes("safe=visible"));
    assert.ok(record.source?.includes("REDACTED"));
    assert.ok(record.url?.includes("REDACTED"));
  });

  it("does not filter info-level entries from other categories", () => {
    appendDiagnostic({
      category: "console",
      level: "info",
      message: "informational",
    });
    assert.equal(getDiagnosticsSnapshot().totalCount, 1);
  });

  it("records info-level network entries once enabled", () => {
    setCaptureNetworkInfo(true);
    appendDiagnostic({
      category: "network",
      level: "info",
      message: "GET 200 OK",
    });
    const snapshot = getDiagnosticsSnapshot();
    assert.equal(snapshot.totalCount, 1);
    assert.equal(snapshot.networkCount, 1);
    assert.equal(snapshot.captureNetworkInfo, true);
  });

  it("persists opt-in to localStorage and clears the key on opt-out", () => {
    setCaptureNetworkInfo(true);
    assert.equal(storage.get(CAPTURE_NETWORK_INFO_STORAGE_KEY), "true");
    setCaptureNetworkInfo(false);
    assert.equal(storage.has(CAPTURE_NETWORK_INFO_STORAGE_KEY), false);
  });

  it("exposes the capture flag through the snapshot", () => {
    assert.equal(getDiagnosticsSnapshot().captureNetworkInfo, false);
    setCaptureNetworkInfo(true);
    assert.equal(getDiagnosticsSnapshot().captureNetworkInfo, true);
  });
});

describe("diagnostics startup transient suppression", () => {
  type Listener = (event: unknown) => void;
  const listeners = new Map<string, Listener>();
  const win = (globalThis as unknown as { window?: Record<string, unknown> }).window!;
  let installCapture: DiagnosticsModule["installDiagnosticsCapture"];
  let realWarn: typeof console.warn;
  let realError: typeof console.error;
  const realDateNow = Date.now;
  // Tracked so afterEach can tear down the interceptors even if an assertion
  // throws mid-test, keeping the module-level capture ref-count clean.
  let activeCleanup: (() => void) | null = null;

  function install(): void {
    activeCleanup = installCapture();
  }

  before(async () => {
    ({ installDiagnosticsCapture: installCapture } =
      await import("../apps/geolibre-desktop/src/lib/diagnostics"));
  });

  beforeEach(() => {
    listeners.clear();
    clearDiagnostics();
    realWarn = console.warn;
    realError = console.error;
    win.fetch = (() => Promise.resolve()) as unknown as typeof fetch;
    win.addEventListener = (type: string, listener: Listener) => {
      listeners.set(type, listener);
    };
    win.removeEventListener = (type: string) => {
      listeners.delete(type);
    };
    delete win.__TAURI_INTERNALS__;
  });

  afterEach(() => {
    activeCleanup?.();
    activeCleanup = null;
    console.warn = realWarn;
    console.error = realError;
    Date.now = realDateNow;
  });

  function rejectionEvent(reason: unknown) {
    let prevented = false;
    return {
      event: {
        reason,
        preventDefault: () => {
          prevented = true;
        },
      },
      wasPrevented: () => prevented,
    };
  }

  function windowErrorEvent(message: string) {
    let prevented = false;
    return {
      event: {
        message,
        filename: "https://web.geolibre.app/",
        lineno: 0,
        colno: 0,
        preventDefault: () => {
          prevented = true;
        },
      },
      wasPrevented: () => prevented,
    };
  }

  it("suppresses benign ResizeObserver delivery-loop errors", () => {
    install();
    for (const message of [
      "ResizeObserver loop completed with undelivered notifications.",
      "ResizeObserver loop limit exceeded",
    ]) {
      const { event, wasPrevented } = windowErrorEvent(message);
      listeners.get("error")?.(event);
      assert.equal(wasPrevented(), true);
    }
    assert.equal(getDiagnosticsSnapshot().totalCount, 0);
  });

  it("still records genuine window errors", () => {
    install();
    const { event, wasPrevented } = windowErrorEvent("ResizeObserver callback failed");
    listeners.get("error")?.(event);
    assert.equal(wasPrevented(), false);
    const [record] = getDiagnosticsSnapshot().records;
    assert.equal(record.message, "ResizeObserver callback failed");
    assert.equal(record.level, "error");
  });

  it("swallows a benign startup fetch rejection under Tauri", () => {
    win.__TAURI_INTERNALS__ = {};
    install();
    const { event, wasPrevented } = rejectionEvent(new TypeError("Failed to fetch"));
    listeners.get("unhandledrejection")?.(event);
    assert.equal(wasPrevented(), true);
    const [record] = getDiagnosticsSnapshot().records;
    assert.equal(record.level, "warning");
    assert.equal(record.category, "network");
  });

  it("leaves a fetch rejection alone outside the Tauri runtime", () => {
    install();
    const { event, wasPrevented } = rejectionEvent(new TypeError("Failed to fetch"));
    listeners.get("unhandledrejection")?.(event);
    assert.equal(wasPrevented(), false);
    const [record] = getDiagnosticsSnapshot().records;
    assert.equal(record.level, "error");
    assert.equal(record.category, "runtime");
  });

  it("does not swallow a fetch rejection after the startup window", () => {
    win.__TAURI_INTERNALS__ = {};
    install();
    // installedAt is captured at install; jump past the grace window so the
    // rejection no longer counts as a startup transient.
    Date.now = () => realDateNow() + 60_000;
    const { event, wasPrevented } = rejectionEvent(new TypeError("Failed to fetch"));
    listeners.get("unhandledrejection")?.(event);
    assert.equal(wasPrevented(), false);
    assert.equal(getDiagnosticsSnapshot().records[0]?.level, "error");
  });

  it("does not swallow a non-fetch rejection under Tauri", () => {
    win.__TAURI_INTERNALS__ = {};
    install();
    const { event, wasPrevented } = rejectionEvent(new Error("boom"));
    listeners.get("unhandledrejection")?.(event);
    assert.equal(wasPrevented(), false);
    assert.equal(getDiagnosticsSnapshot().records[0]?.level, "error");
  });

  it("records but does not echo Tauri's IPC fallback warning", () => {
    win.__TAURI_INTERNALS__ = {};
    let echoed: unknown[] | null = null;
    console.warn = (...args: unknown[]) => {
      echoed = args;
    };
    install();
    console.warn(
      "IPC custom protocol failed, Tauri will now use the postMessage interface instead",
      new TypeError("Failed to fetch"),
    );
    assert.equal(echoed, null);
    assert.equal(getDiagnosticsSnapshot().records[0]?.level, "warning");
  });

  it("echoes the IPC fallback warning after the startup window", () => {
    win.__TAURI_INTERNALS__ = {};
    let echoed: unknown[] | null = null;
    console.warn = (...args: unknown[]) => {
      echoed = args;
    };
    install();
    Date.now = () => realDateNow() + 60_000;
    const message =
      "IPC custom protocol failed, Tauri will now use the postMessage interface instead";
    console.warn(message);
    assert.deepEqual(echoed, [message]);
  });

  it("still echoes ordinary warnings under Tauri", () => {
    win.__TAURI_INTERNALS__ = {};
    let echoed: unknown[] | null = null;
    console.warn = (...args: unknown[]) => {
      echoed = args;
    };
    install();
    console.warn("a normal warning");
    assert.deepEqual(echoed, ["a normal warning"]);
  });

  it("keeps the benign globe easing warning out of diagnostics but echoes it", () => {
    let echoed: unknown[] | null = null;
    console.warn = (...args: unknown[]) => {
      echoed = args;
    };
    install();
    const message = "Easing around a point is not supported under globe projection.";
    console.warn(message);
    // Echoed to the console for contributors, but not recorded in the panel.
    assert.deepEqual(echoed, [message]);
    assert.equal(getDiagnosticsSnapshot().totalCount, 0);
  });

  it("keeps the benign three.js multiple-instances warning out of diagnostics but echoes it", () => {
    let echoed: unknown[] | null = null;
    console.warn = (...args: unknown[]) => {
      echoed = args;
    };
    install();
    const message = "WARNING: Multiple instances of Three.js being imported.";
    console.warn(message);
    // Echoed to the console for contributors, but not recorded in the panel.
    assert.deepEqual(echoed, [message]);
    assert.equal(getDiagnosticsSnapshot().totalCount, 0);
  });

  it("records a missing style image as info, listed but not counted as a warning", () => {
    const echoed: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      echoed.push(args);
    };
    install();
    // MapLibre 6 wording, then the one older MapLibre and Mapbox GL use.
    const messages = [
      'Image "office" could not be loaded. Please make sure you have added the image before it is needed with map.addImage(), resolved it with map.setMissingStyleImageResolver(), or included it in a "sprite" property in your style.',
      'Image "toll_booth" could not be loaded. Please make sure you have added the image with map.addImage() or a "sprite" property in your style. You can provide missing images by listening for the "styleimagemissing" map event.',
      // A data-driven image name can contain a line break.
      'Image "line\nbreak" could not be loaded. Please make sure you have added the image before it is needed with map.addImage().',
    ];
    for (const message of messages) console.warn(message);
    console.warn("a normal warning");
    assert.deepEqual(echoed, [...messages.map((message) => [message]), ["a normal warning"]]);
    const snapshot = getDiagnosticsSnapshot();
    assert.equal(snapshot.totalCount, 4);
    assert.equal(snapshot.warningCount, 1);
    assert.deepEqual(
      snapshot.records.map((record) => [record.category, record.level]),
      [
        ["console", "warning"],
        ["console", "info"],
        ["console", "info"],
        ["console", "info"],
      ],
    );
  });

  it("passes every completed response to network observers, logged or not", async () => {
    const { observeNetworkResponses } =
      await import("../apps/geolibre-desktop/src/lib/diagnostics");
    const statuses = [200, 404];
    win.fetch = (() =>
      Promise.resolve(new Response(null, { status: statuses.shift() }))) as unknown as typeof fetch;
    install();
    const seen: Array<{ url: string; status: number }> = [];
    const stop = observeNetworkResponses(({ url, status }) => seen.push({ url, status }));
    // A throwing observer must not break the request or the others.
    const stopThrowing = observeNetworkResponses(() => {
      throw new Error("observer bug");
    });
    await (win.fetch as typeof fetch)("https://t.example/1/0/0.png");
    stop();
    await (win.fetch as typeof fetch)("https://t.example/1/0/1.png");
    stopThrowing();
    assert.deepEqual(seen, [{ url: "https://t.example/1/0/0.png", status: 200 }]);
  });

  it("flags an unmarked non-ok response as an error", async () => {
    win.fetch = (() =>
      Promise.resolve(
        new Response(null, { status: 404, statusText: "Not Found" }),
      )) as unknown as typeof fetch;
    install();
    await (win.fetch as typeof fetch)("/missing.json");
    const [record] = getDiagnosticsSnapshot().records;
    assert.equal(record.category, "network");
    assert.equal(record.level, "error");
    assert.equal(getDiagnosticsSnapshot().errorCount, 1);
  });

  for (const responseType of ["opaque", "opaqueredirect"] as const) {
    it(`treats a resolved ${responseType} response as informational`, async () => {
      setCaptureNetworkInfo(true);
      try {
        // Browsers expose a successful no-cors response with these exact fields:
        // the actual HTTP status is intentionally hidden, so status 0 and
        // ok=false must not be mistaken for a network failure. A manual
        // cross-origin redirect exposes the same fields as `opaqueredirect`.
        const opaqueResponse = {
          ok: false,
          status: 0,
          statusText: "",
          type: responseType,
        } as Response;
        win.fetch = (() => Promise.resolve(opaqueResponse)) as unknown as typeof fetch;
        install();
        await (win.fetch as typeof fetch)("https://www.google-analytics.com/g/collect", {
          mode: "no-cors",
          method: "POST",
        });
        const [record] = getDiagnosticsSnapshot().records;
        assert.equal(record.category, "network");
        assert.equal(record.level, "info");
        assert.equal(record.status, 0);
        assert.equal(getDiagnosticsSnapshot().errorCount, 0);
      } finally {
        setCaptureNetworkInfo(false);
      }
    });
  }

  it("downgrades a non-ok response on an optional-resource request", async () => {
    setCaptureNetworkInfo(true);
    try {
      win.fetch = (() =>
        Promise.resolve(
          new Response(null, { status: 404, statusText: "Not Found" }),
        )) as unknown as typeof fetch;
      install();
      await (win.fetch as typeof fetch)("/admin-profile.json", {
        headers: { [OPTIONAL_RESOURCE_HEADER]: "1" },
      });
      const [record] = getDiagnosticsSnapshot().records;
      assert.equal(record.category, "network");
      // Marked optional, so the 404 is informational rather than an error.
      assert.equal(record.level, "info");
      assert.equal(getDiagnosticsSnapshot().errorCount, 0);
    } finally {
      setCaptureNetworkInfo(false);
    }
  });

  it("logs listed HTTP statuses as info and strips the expected-status marker", async () => {
    setCaptureNetworkInfo(true);
    try {
      const statuses = [410, 500];
      const forwardedHeaders: Headers[] = [];
      win.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
        forwardedHeaders.push(new Headers(init?.headers));
        const status = statuses.shift()!;
        return Promise.resolve(new Response(null, { status }));
      }) as typeof fetch;
      install();
      for (let index = 0; index < 2; index += 1) {
        await (win.fetch as typeof fetch)("/mssql/write", {
          method: "POST",
          headers: { [EXPECTED_STATUS_HEADER]: "410" },
        });
      }

      const records = getDiagnosticsSnapshot().records;
      assert.deepEqual(
        records.map((record) => [record.status, record.level]),
        [
          [500, "error"],
          [410, "info"],
        ],
      );
      assert.equal(getDiagnosticsSnapshot().errorCount, 1);
      assert.ok(forwardedHeaders.every((headers) => !headers.has(EXPECTED_STATUS_HEADER)));
    } finally {
      setCaptureNetworkInfo(false);
    }
  });

  it("treats init.headers as replacing a Request's optional marker", async () => {
    win.fetch = (() =>
      Promise.resolve(
        new Response(null, { status: 404, statusText: "Not Found" }),
      )) as unknown as typeof fetch;
    install();
    // The Request carries the optional marker, but init.headers replaces the
    // Request's headers entirely (fetch spec), dropping it — so the 404 is a
    // real error.
    await (win.fetch as typeof fetch)(
      new Request("http://localhost/admin-profile.json", {
        headers: { [OPTIONAL_RESOURCE_HEADER]: "1" },
      }),
      { headers: {} },
    );
    const [record] = getDiagnosticsSnapshot().records;
    assert.equal(record.category, "network");
    assert.equal(record.level, "error");
    assert.equal(getDiagnosticsSnapshot().errorCount, 1);
  });

  it("downgrades a thrown network error on an optional-resource request", async () => {
    setCaptureNetworkInfo(true);
    try {
      win.fetch = (() =>
        Promise.reject(new TypeError("Failed to fetch"))) as unknown as typeof fetch;
      install();
      await (win.fetch as typeof fetch)("/admin-profile.json", {
        headers: { [OPTIONAL_RESOURCE_HEADER]: "1" },
      }).catch(() => {});
      const [record] = getDiagnosticsSnapshot().records;
      assert.equal(record.category, "network");
      // Optional, so even a thrown failure is informational rather than an error.
      assert.equal(record.level, "info");
      assert.equal(getDiagnosticsSnapshot().errorCount, 0);
    } finally {
      setCaptureNetworkInfo(false);
    }
  });

  it("downgrades a benign startup fetch failure under Tauri to a warning", async () => {
    win.__TAURI_INTERNALS__ = {};
    win.fetch = (() => Promise.reject(new TypeError("Load failed"))) as unknown as typeof fetch;
    install();
    await (win.fetch as typeof fetch)("http://ipc.localhost/main").catch(() => {});
    const [record] = getDiagnosticsSnapshot().records;
    assert.equal(record.category, "network");
    // The Tauri custom-protocol warm-up at launch retries over postMessage, so
    // it is a benign transient rather than a critical error (issue #657).
    assert.equal(record.level, "warning");
    assert.equal(getDiagnosticsSnapshot().errorCount, 0);
    // The panel badge reads warningCount, so assert it tracks the downgrade.
    assert.equal(getDiagnosticsSnapshot().warningCount, 1);
  });

  it("does not mislabel an external startup fetch failure under Tauri as a custom-protocol warm-up (#4141)", async () => {
    win.__TAURI_INTERNALS__ = {};
    win.fetch = (() => Promise.reject(new TypeError("Failed to fetch"))) as unknown as typeof fetch;
    install();
    await (win.fetch as typeof fetch)(
      "https://api.github.com/repos/opengeos/GeoLibre/releases/latest",
    ).catch(() => {});
    const [record] = getDiagnosticsSnapshot().records;
    assert.equal(record.category, "network");
    assert.equal(record.level, "error");
    assert.ok(!record.message.includes("benign Tauri custom-protocol warm-up"));
  });

  it("keeps a startup fetch failure outside the Tauri runtime as an error", async () => {
    win.fetch = (() => Promise.reject(new TypeError("Failed to fetch"))) as unknown as typeof fetch;
    install();
    await (win.fetch as typeof fetch)("https://example.com/data").catch(() => {});
    const [record] = getDiagnosticsSnapshot().records;
    assert.equal(record.category, "network");
    assert.equal(record.level, "error");
    assert.equal(getDiagnosticsSnapshot().errorCount, 1);
  });

  it("flags a fetch failure after the startup window as an error under Tauri", async () => {
    win.__TAURI_INTERNALS__ = {};
    win.fetch = (() => Promise.reject(new TypeError("Load failed"))) as unknown as typeof fetch;
    install();
    // Jump past the grace window so the failure is no longer a startup transient.
    Date.now = () => realDateNow() + 60_000;
    await (win.fetch as typeof fetch)("http://ipc.localhost/main").catch(() => {});
    const [record] = getDiagnosticsSnapshot().records;
    assert.equal(record.level, "error");
    assert.equal(getDiagnosticsSnapshot().errorCount, 1);
  });

  it("classifies a genuine fetch network failure with an actionable hint", async () => {
    win.fetch = (() => Promise.reject(new TypeError("Failed to fetch"))) as unknown as typeof fetch;
    install();
    await (win.fetch as typeof fetch)("https://example.com/data").catch(() => {});
    const [record] = getDiagnosticsSnapshot().records;
    assert.equal(record.level, "error");
    // The opaque browser error is interpreted rather than left as a raw stack.
    assert.match(record.message, /network\/TLS\/CORS/);
    assert.ok(record.detail?.includes("CORS"));
    // The raw error is still preserved after the hint.
    assert.ok(record.detail?.includes("Failed to fetch"));
  });

  it("does not append a redundant label for an unclassified failure", async () => {
    win.fetch = (() => Promise.reject(new Error("some opaque failure"))) as unknown as typeof fetch;
    install();
    await (win.fetch as typeof fetch)("https://example.com/data").catch(() => {});
    const [record] = getDiagnosticsSnapshot().records;
    assert.equal(record.level, "error");
    // An "unknown" classification must not render "request failed (request failed)".
    assert.equal(record.message, "GET request failed");
    assert.ok(!/\(request failed\)/.test(record.message));
  });

  it("coalesces repeated offline remote fetch failures per origin into one warning (#4140)", async () => {
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      get: () => ({ onLine: false }),
    });
    try {
      let rejectError = new TypeError("Failed to fetch");
      win.fetch = (() => Promise.reject(rejectError)) as unknown as typeof fetch;
      install();
      await (win.fetch as typeof fetch)(
        "https://tiles.openfreemap.org/natural_earth/5/1/2.png",
      ).catch(() => {});
      await (win.fetch as typeof fetch)(
        "https://tiles.openfreemap.org/natural_earth/5/1/3.png",
      ).catch(() => {});
      await (win.fetch as typeof fetch)(
        "https://tiles.openfreemap.org/natural_earth/5/1/4.png",
      ).catch(() => {});
      // Firefox rejects offline fetches with "NetworkError when attempting to fetch resource."
      rejectError = new TypeError("NetworkError when attempting to fetch resource.");
      await (win.fetch as typeof fetch)(
        "https://tiles.openfreemap.org/natural_earth/5/1/5.png",
      ).catch(() => {});
      await (win.fetch as typeof fetch)("https://api.example.com/tiles/1/0/0.png").catch(() => {});
      await (win.fetch as typeof fetch)("https://api.example.com/tiles/1/0/1.png").catch(() => {});
      const snap = getDiagnosticsSnapshot();
      assert.equal(snap.errorCount, 0);
      assert.equal(snap.warningCount, 2);
      assert.equal(snap.totalCount, 2);
      assert.equal(snap.records[0]?.message, "GET request failed (offline)");
      assert.equal(snap.records[1]?.message, "GET request failed (offline)");
      // Must not be mislabeled as a CORS rejection while offline.
      assert.ok(!snap.records[0]?.detail?.includes("CORS"));
    } finally {
      if (originalNavigator) {
        Object.defineProperty(globalThis, "navigator", originalNavigator);
      } else {
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }
  });
});

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { EMBED_API_SOURCE, EMBED_API_VERSION, connect } from "../packages/embed/src/index";

const originalWindow = (globalThis as { window?: unknown }).window;

class HostWindow extends EventTarget {
  setTimeout = setTimeout;
  clearTimeout = clearTimeout;
}

function harness() {
  const host = new HostWindow();
  const sent: Array<{ message: Record<string, unknown>; origin: string }> = [];
  const frameWindow = {
    postMessage(message: Record<string, unknown>, origin: string) {
      sent.push({ message, origin });
    },
  };
  (globalThis as { window?: unknown }).window = host;
  const iframe = { contentWindow: frameWindow } as unknown as HTMLIFrameElement;
  const receive = (
    type: string,
    payload: Record<string, unknown>,
    origin = "https://app.test",
    source: unknown = frameWindow,
    protocolSource: string = EMBED_API_SOURCE,
  ) => {
    const event = new Event("message");
    Object.defineProperties(event, {
      data: {
        value: { v: EMBED_API_VERSION, source: protocolSource, type, payload },
      },
      origin: { value: origin },
      source: { value: source },
    });
    host.dispatchEvent(event);
  };
  return { host, iframe, receive, sent };
}

afterEach(() => {
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = originalWindow;
});

describe("@geolibre/embed client", () => {
  it("filters ready events by source, frame, and exact origin", async () => {
    const { iframe, receive } = harness();
    const pending = connect(iframe, { origin: "https://app.test", timeoutMs: 100 });
    receive("ready", {}, "https://other.test");
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(settled, false);
    receive("ready", {}, "https://app.test", {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(settled, false);
    receive("ready", {}, "https://app.test", undefined, "another-app");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(settled, false);
    receive("ready", {});
    const client = await pending;
    client.disconnect();
  });

  it("correlates acknowledgements and returns result payloads", async () => {
    const { iframe, receive, sent } = harness();
    const pending = connect(iframe, { origin: "https://app.test" });
    receive("ready", {});
    const client = await pending;
    const layersPromise = client.listLayers();
    const request = sent.at(-1)!.message;
    receive("ack", {
      requestId: request.requestId,
      ok: true,
      result: [{ id: "roads", name: "Roads", type: "geojson", visible: true, opacity: 1 }],
    });
    assert.equal((await layersPromise)[0]?.id, "roads");
    client.disconnect();
  });

  it("delivers ack to subscribers as well as to the waiting command", async () => {
    // `ack` is a key of EmbedEventMap, so `on("ack", ...)` type-checks — it has
    // to actually fire, including for an ack no request is waiting on.
    const { iframe, receive, sent } = harness();
    const pending = connect(iframe, { origin: "https://app.test" });
    receive("ready", {});
    const client = await pending;
    const seen: Array<{ requestId: string; ok: boolean }> = [];
    const off = client.on("ack", (payload) => seen.push(payload));
    const viewport = client.getViewport();
    const requestId = sent.at(-1)!.message.requestId as string;
    receive("ack", { requestId, ok: true, result: { zoom: 4 } });
    await viewport;
    receive("ack", { requestId: "never-sent", ok: false, error: "stale" });
    assert.deepEqual(
      seen.map((entry) => [entry.requestId, entry.ok]),
      [
        [requestId, true],
        ["never-sent", false],
      ],
    );
    off();
    receive("ack", { requestId: "after-off", ok: true });
    assert.equal(seen.length, 2);
    client.disconnect();
  });

  it("reads, sets and resets app parameters", async () => {
    const { iframe, receive, sent } = harness();
    const pending = connect(iframe, { origin: "https://app.test" });
    receive("ready", {});
    const client = await pending;
    const answer = (result?: unknown) =>
      receive("ack", { requestId: sent.at(-1)!.message.requestId, ok: true, result });

    const read = client.getAppParameters();
    assert.equal(sent.at(-1)!.message.type, "getAppParameters");
    const labels = {
      id: "labels",
      label: "Labels",
      type: "boolean",
      value: true,
      defaultValue: true,
    };
    answer([labels]);
    assert.deepEqual(await read, [labels]);

    const set = client.setAppParameter("labels", false);
    assert.equal(sent.at(-1)!.message.type, "setAppParameter");
    assert.deepEqual(sent.at(-1)!.message.payload, { id: "labels", value: false });
    answer();
    await set;

    const reset = client.resetAppParameters();
    assert.equal(sent.at(-1)!.message.type, "resetAppParameters");
    answer();
    await reset;
    client.disconnect();
  });

  it("reads features back and subscribes to featuresChanged", async () => {
    const { iframe, receive, sent } = harness();
    const pending = connect(iframe, { origin: "https://app.test" });
    receive("ready", {});
    const client = await pending;
    const changes: Array<{ layerId: string; featureCount: number; removed?: boolean }> = [];
    client.on("featuresChanged", (payload) => changes.push(payload));
    receive("featuresChanged", { layerId: "sketches", featureCount: 2 });
    receive("featuresChanged", { layerId: "sketches", featureCount: 0, removed: true });
    assert.deepEqual(changes, [
      { layerId: "sketches", featureCount: 2 },
      { layerId: "sketches", featureCount: 0, removed: true },
    ]);

    const drawings = client.getDrawnFeatures();
    assert.equal(sent.at(-1)!.message.type, "getDrawnFeatures");
    assert.deepEqual(sent.at(-1)!.message.payload, {});
    receive("ack", { requestId: sent.at(-1)!.message.requestId, ok: true, result: [] });
    assert.deepEqual(await drawings, []);

    const named = client.getLayerFeatures("parcels");
    assert.equal(sent.at(-1)!.message.type, "getLayerFeatures");
    assert.deepEqual(sent.at(-1)!.message.payload, { layerId: "parcels" });
    receive("ack", {
      requestId: sent.at(-1)!.message.requestId,
      ok: false,
      error: 'No layer with id "parcels"',
    });
    await assert.rejects(named, /No layer with id/);
    client.disconnect();
  });

  it("rejects pending requests on disconnect", async () => {
    const { iframe, receive } = harness();
    const pending = connect(iframe, { origin: "https://app.test" });
    receive("ready", {});
    const client = await pending;
    const viewport = client.getViewport();
    client.disconnect();
    await assert.rejects(viewport, /disconnected/i);
  });

  it("rejects a bad origin instead of throwing out of the call", async () => {
    // `connect` is typed to return a Promise, so `connect(...).catch(...)` has
    // to see an origin failure — a synchronous throw would escape it entirely.
    const { iframe } = harness();
    for (const origin of ["not-a-url", "mailto:a@b.com"]) {
      let thrown: unknown = null;
      let pending: Promise<unknown> | null = null;
      try {
        pending = connect(iframe, { origin, timeoutMs: 5 });
      } catch (error) {
        thrown = error;
      }
      assert.equal(thrown, null, `connect threw synchronously for "${origin}"`);
      await assert.rejects(pending as Promise<unknown>, /origin|Invalid URL/i);
    }
  });

  it("rejects an iframe that has no contentWindow", async () => {
    const iframe = { contentWindow: null } as unknown as HTMLIFrameElement;
    await assert.rejects(
      connect(iframe, { origin: "https://app.test", timeoutMs: 5 }),
      /contentWindow/,
    );
  });

  it("times out when the frame never becomes ready", async () => {
    const { iframe } = harness();
    await assert.rejects(
      connect(iframe, { origin: "https://app.test", timeoutMs: 5 }),
      /timed out/i,
    );
  });

  it("times out a command that receives no acknowledgement", async () => {
    const { iframe, receive } = harness();
    const pending = connect(iframe, {
      origin: "https://app.test",
      requestTimeoutMs: 5,
    });
    receive("ready", {});
    const client = await pending;
    await assert.rejects(client.listLayers(), /response to "listLayers"/i);
    client.disconnect();
  });

  it("sends a readiness ping on connect so already-loaded iframes resolve immediately", async () => {
    const { iframe, sent, receive } = harness();
    const pending = connect(iframe, { origin: "https://app.test", timeoutMs: 50 });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].message.type, "ping");
    assert.equal(sent[0].origin, "https://app.test");
    receive("ready", { version: "3.9.0" });
    const client = await pending;
    client.disconnect();
  });

  it("supports AbortSignal on connect() for both pre-aborted and mid-flight cancellation", async () => {
    const { iframe, sent } = harness();

    // Pre-aborted signal rejects immediately without sending ping.
    const pre = new AbortController();
    pre.abort();
    await assert.rejects(
      connect(iframe, { origin: "https://app.test", signal: pre.signal }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.equal(sent.length, 0);

    // Mid-flight abort with custom reason cleans up and rejects immediately.
    const mid = new AbortController();
    const connecting = connect(iframe, {
      origin: "https://app.test",
      timeoutMs: 5000,
      signal: mid.signal,
    });
    assert.equal(sent.length, 1);
    mid.abort(new Error("user cancelled"));
    await assert.rejects(connecting, /user cancelled/);
  });

  it("supports AbortSignal on command methods without leaking listeners or non-cloneable payloads", async () => {
    const { iframe, receive, sent } = harness();
    const pending = connect(iframe, { origin: "https://app.test" });
    receive("ready", {});
    const client = await pending;

    // Pre-aborted request rejects immediately and never posts a message.
    const sentBefore = sent.length;
    const pre = new AbortController();
    pre.abort();
    await assert.rejects(
      client.listLayers({ signal: pre.signal }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.equal(sent.length, sentBefore);

    // Mid-flight abort rejects and ignores any late ack cleanly.
    const mid = new AbortController();
    const inFlight = client.getViewport({ signal: mid.signal });
    const requestId = sent.at(-1)!.message.requestId as string;
    mid.abort();
    await assert.rejects(
      inFlight,
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    // Late ack after abort must not throw.
    receive("ack", { requestId, ok: true, result: { zoom: 4 } });

    // addData must strip signal and timeoutMs from the wire payload before postMessage.
    const dataController = new AbortController();
    const addPromise = client.addData("https://example.com/roads.geojson", {
      fit: false,
      signal: dataController.signal,
      timeoutMs: 5000,
    });
    const payload = sent.at(-1)!.message.payload as Record<string, unknown>;
    assert.equal(payload.url, "https://example.com/roads.geojson");
    assert.equal(payload.fit, false);
    assert.equal("signal" in payload, false);
    assert.equal("timeoutMs" in payload, false);
    receive("ack", { requestId: sent.at(-1)!.message.requestId, ok: true, result: ["roads"] });
    assert.deepEqual(await addPromise, ["roads"]);

    client.disconnect();
  });

  it("recovers cleanly across iframe load + reload handshake while preserving subscriptions", async () => {
    const host = new HostWindow();
    (globalThis as { window?: unknown }).window = host;

    const iframeTarget = new EventTarget();
    const sent1: Array<{ message: Record<string, unknown>; origin: string }> = [];
    const sent2: Array<{ message: Record<string, unknown>; origin: string }> = [];
    const frameWindow1 = {
      postMessage(message: Record<string, unknown>, origin: string) {
        sent1.push({ message, origin });
      },
    };
    const frameWindow2 = {
      postMessage(message: Record<string, unknown>, origin: string) {
        sent2.push({ message, origin });
      },
    };
    let currentFrame: unknown = frameWindow1;
    Object.defineProperty(iframeTarget, "contentWindow", {
      get: () => currentFrame,
      configurable: true,
    });
    const iframe = iframeTarget as unknown as HTMLIFrameElement;

    const dispatchFrom = (source: unknown, type: string, payload: Record<string, unknown>) => {
      const event = new Event("message");
      Object.defineProperties(event, {
        data: { value: { v: EMBED_API_VERSION, source: EMBED_API_SOURCE, type, payload } },
        origin: { value: "https://app.test" },
        source: { value: source },
      });
      host.dispatchEvent(event);
    };

    const connecting = connect(iframe, { origin: "https://app.test", requestTimeoutMs: 2000 });
    dispatchFrom(frameWindow1, "ready", { version: "3.13.0" });
    const client = await connecting;

    const reloadedEvents: Array<{ version?: string }> = [];
    const viewEvents: Array<{ zoom: number }> = [];
    client.on("reloaded", (p) => reloadedEvents.push(p));
    client.on("viewChanged", (v) => viewEvents.push({ zoom: v.zoom }));

    // Start an in-flight command before reload; it must reject cleanly on reload.
    const staleRequest = client.listLayers();

    // Simulate iframe reload: contentWindow swaps and iframe fires "load".
    currentFrame = frameWindow2;
    iframeTarget.dispatchEvent(new Event("load"));

    await assert.rejects(staleRequest, /reloaded/i);
    assert.equal(sent2.length, 1);
    assert.equal(sent2[0].message.type, "ping");

    // Commands initiated while reload is in progress wait for the new ready handshake.
    const queuedAfterLoad = client.getRenderer();
    const readyWait = client.ready();
    assert.equal(sent2.length, 1, "command waits until reloaded frame announces ready");

    // Reloaded iframe finishes booting and sends ready.
    dispatchFrom(frameWindow2, "ready", { version: "3.13.1" });
    await readyWait;
    assert.deepEqual(reloadedEvents, [{ version: "3.13.1" }]);

    // Queued command now executes against the new contentWindow.
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(sent2.at(-1)!.message.type, "getRenderer");
    dispatchFrom(frameWindow2, "ack", {
      requestId: sent2.at(-1)!.message.requestId,
      ok: true,
      result: "cesium",
    });
    assert.equal(await queuedAfterLoad, "cesium");

    // Existing subscriptions still receive events from the reloaded iframe.
    dispatchFrom(frameWindow2, "viewChanged", {
      center: [0, 0],
      zoom: 7,
      bearing: 0,
      pitch: 0,
    });
    assert.deepEqual(viewEvents, [{ zoom: 7 }]);

    // Aborting ready() while waiting on a second reload rejects cleanly.
    iframeTarget.dispatchEvent(new Event("load"));
    const abortReload = new AbortController();
    const waiting = client.ready({ signal: abortReload.signal });
    abortReload.abort();
    await assert.rejects(
      waiting,
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );

    // Direct reload without an iframe "load" event (new instanceId) also fails stale requests.
    dispatchFrom(frameWindow2, "ready", { version: "3.13.2", instanceId: "inst-2" });
    const stale2 = client.exportImage();
    dispatchFrom(frameWindow2, "ready", { version: "3.13.3", instanceId: "inst-3" });
    await assert.rejects(stale2, /reloaded/i);
    assert.equal(reloadedEvents.at(-1)?.version, "3.13.3");

    client.disconnect();
  });

  it("preserves in-flight commands on same-document repeated ready (renderer hand-off) and handles reload after cross-origin load", async () => {
    const host = new HostWindow();
    (globalThis as { window?: unknown }).window = host;

    const iframeTarget = new EventTarget();
    const sent: Array<{ message: Record<string, unknown>; origin: string }> = [];
    const sameProxyWindow = {
      postMessage(message: Record<string, unknown>, origin: string) {
        sent.push({ message, origin });
      },
    };
    Object.defineProperty(iframeTarget, "contentWindow", {
      get: () => sameProxyWindow,
      configurable: true,
    });
    const iframe = iframeTarget as unknown as HTMLIFrameElement;

    const dispatch = (type: string, payload: Record<string, unknown>) => {
      const event = new Event("message");
      Object.defineProperties(event, {
        data: { value: { v: EMBED_API_VERSION, source: EMBED_API_SOURCE, type, payload } },
        origin: { value: "https://app.test" },
        source: { value: sameProxyWindow },
      });
      host.dispatchEvent(event);
    };

    // Connect AFTER a cross-origin iframe has already finished loading (documentReadyState: "complete").
    const connecting = connect(iframe, { origin: "https://app.test", requestTimeoutMs: 2000 });
    dispatch("ready", {
      version: "3.13.0",
      instanceId: "doc-a",
      documentReadyState: "complete",
    });
    const client = await connecting;

    const reloadedEvents: Array<{ version?: string; instanceId?: string }> = [];
    client.on("reloaded", (p) => reloadedEvents.push(p));

    // Same-document renderer hand-off emits ready again with the same instanceId:
    // in-flight addData/listLayers must NOT be rejected and "reloaded" must NOT fire.
    const inFlight = client.listLayers();
    const reqId = sent.at(-1)!.message.requestId;
    dispatch("ready", {
      version: "3.13.0",
      instanceId: "doc-a",
      documentReadyState: "complete",
    });
    assert.deepEqual(reloadedEvents, [], "same-document ready must not emit reloaded");
    dispatch("ack", { requestId: reqId, ok: true, result: [] });
    assert.deepEqual(await inFlight, []);

    // Legacy frame without instanceId repeating ready on same WindowProxy also keeps commands alive.
    const inFlightLegacy = client.getRenderer();
    const legacyReqId = sent.at(-1)!.message.requestId;
    dispatch("ready", { version: "3.13.0" });
    assert.deepEqual(reloadedEvents, []);
    dispatch("ack", { requestId: legacyReqId, ok: true, result: "cesium" });
    assert.equal(await inFlightLegacy, "cesium");

    // Now the cross-origin iframe actually reloads, reusing the SAME WindowProxy.
    // Because the initial load already finished before connect(), this load MUST reset readiness.
    const staleCmd = client.getViewport();
    iframeTarget.dispatchEvent(new Event("load"));
    await assert.rejects(staleCmd, /reloaded/i);

    const queuedCmd = client.getRenderer();
    const countBeforeReady = sent.length;
    dispatch("ready", {
      version: "3.13.1",
      instanceId: "doc-b",
      documentReadyState: "complete",
    });
    assert.deepEqual(reloadedEvents, [{ version: "3.13.1", instanceId: "doc-b" }]);
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(sent.length > countBeforeReady);
    dispatch("ack", {
      requestId: sent.at(-1)!.message.requestId,
      ok: true,
      result: "maplibre",
    });
    assert.equal(await queuedCmd, "maplibre");

    client.disconnect();
  });

  it("does not falsely reset active commands when load fires after ready on initial boot or fast reload", async () => {
    const host = new HostWindow();
    (globalThis as { window?: unknown }).window = host;

    const iframeTarget = new EventTarget();
    const sent1: Array<{ message: Record<string, unknown>; origin: string }> = [];
    const sent2: Array<{ message: Record<string, unknown>; origin: string }> = [];
    const frameWindow1 = {
      postMessage(message: Record<string, unknown>, origin: string) {
        sent1.push({ message, origin });
      },
    };
    const frameWindow2 = {
      postMessage(message: Record<string, unknown>, origin: string) {
        sent2.push({ message, origin });
      },
    };
    let currentFrame: unknown = frameWindow1;
    Object.defineProperty(iframeTarget, "contentWindow", {
      get: () => currentFrame,
      configurable: true,
    });
    const iframe = iframeTarget as unknown as HTMLIFrameElement;

    const dispatchFrom = (source: unknown, type: string, payload: Record<string, unknown>) => {
      const event = new Event("message");
      Object.defineProperties(event, {
        data: { value: { v: EMBED_API_VERSION, source: EMBED_API_SOURCE, type, payload } },
        origin: { value: "https://app.test" },
        source: { value: source },
      });
      host.dispatchEvent(event);
    };

    // Case 1: Initial ready arrives while document is still interactive (before initial iframe load).
    const connecting = connect(iframe, { origin: "https://app.test", requestTimeoutMs: 2000 });
    dispatchFrom(frameWindow1, "ready", {
      version: "3.13.0",
      instanceId: "boot-1",
      documentReadyState: "interactive",
    });
    const client = await connecting;

    const firstCommand = client.listLayers();
    const firstReqId = sent1.at(-1)!.message.requestId;
    // Trailing initial load event for frameWindow1 must NOT reject firstCommand.
    iframeTarget.dispatchEvent(new Event("load"));
    dispatchFrom(frameWindow1, "ack", { requestId: firstReqId, ok: true, result: [] });
    assert.deepEqual(await firstCommand, []);

    // Case 2: Fast reload where frameWindow2 posts ready before its load event fires.
    currentFrame = frameWindow2;
    dispatchFrom(frameWindow2, "ready", {
      version: "3.13.1",
      instanceId: "boot-2",
      documentReadyState: "interactive",
    });
    const afterFastReload = client.getRenderer();
    const fastReqId = sent2.at(-1)!.message.requestId;
    // Trailing load event for frameWindow2 must NOT reject afterFastReload.
    iframeTarget.dispatchEvent(new Event("load"));
    dispatchFrom(frameWindow2, "ack", { requestId: fastReqId, ok: true, result: "maplibre" });
    assert.equal(await afterFastReload, "maplibre");

    // Case 3: Subsequent real reload (load fires again after frameWindow2 already loaded) DOES reset.
    const staleBeforeThirdReload = client.getViewport();
    iframeTarget.dispatchEvent(new Event("load"));
    await assert.rejects(staleBeforeThirdReload, /reloaded/i);

    client.disconnect();
  });
});

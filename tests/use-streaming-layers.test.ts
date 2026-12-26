import { act, render, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { DEFAULT_LAYER_STYLE, type GeoLibreLayer, type StreamingLayerConfig } from "@geolibre/core";

const { useStreamingLayers } =
  await import("../apps/geolibre-desktop/src/hooks/desktop-shell/useStreamingLayers");
const { approveStreamAutoConnect, clearStreamAutoConnectApprovals, useStreamingRuntimeStore } =
  await import("../apps/geolibre-desktop/src/lib/streaming-runtime");

function StreamingHarness() {
  useStreamingLayers();
  return null;
}

function makeStreamingLayer(
  id: string,
  config: StreamingLayerConfig,
  visible = true,
): GeoLibreLayer {
  const emptyFc = { type: "FeatureCollection" as const, features: [] };
  return {
    id,
    name: `Stream ${id}`,
    type: "streaming",
    visible,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    source: { type: "geojson", data: emptyFc },
    geojson: emptyFc,
    streaming: config,
    metadata: {},
  };
}

interface RecordedSocket {
  url: string;
  closed: boolean;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: (() => void) | null;
  close(): void;
}

function installFakeWebSocket() {
  const prev = globalThis.WebSocket;
  const sockets: RecordedSocket[] = [];
  class FakeWebSocket implements RecordedSocket {
    url: string;
    closed = false;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
    close() {
      this.closed = true;
    }
  }
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    writable: true,
    value: FakeWebSocket,
  });
  return {
    sockets,
    restore() {
      Object.defineProperty(globalThis, "WebSocket", {
        configurable: true,
        writable: true,
        value: prev,
      });
    },
  };
}

afterEach(() => {
  useStreamingRuntimeStore.getState().reset();
  clearStreamAutoConnectApprovals();
});

describe("useStreamingLayers", () => {
  it("pauses and refuses auto-connect when a running layer's config changes without re-approval", () => {
    const wsMock = installFakeWebSocket();
    try {
      const configA: StreamingLayerConfig = {
        protocol: "websocket",
        url: "wss://trusted.example.com/feed",
      };
      const configB: StreamingLayerConfig = {
        protocol: "websocket",
        url: "wss://unapproved.example.com/feed",
      };
      const configC: StreamingLayerConfig = {
        protocol: "websocket",
        url: "wss://approved-next.example.com/feed",
      };

      approveStreamAutoConnect("stream-1", configA);
      useAppStore.getState().addLayer(makeStreamingLayer("stream-1", configA));

      render(createElement(StreamingHarness));
      assert.equal(wsMock.sockets.length, 1);
      assert.equal(wsMock.sockets[0]?.url, configA.url);
      wsMock.sockets[0]?.onopen?.();
      assert.equal(useStreamingRuntimeStore.getState().layers["stream-1"]?.status, "connected");

      // Mutating the streaming config without approving the new signature must stop the
      // old controller, force paused=true, and avoid opening a new WebSocket.
      act(() => {
        useAppStore.getState().updateLayer("stream-1", { streaming: configB });
      });
      assert.equal(wsMock.sockets[0]?.closed, true);
      assert.equal(wsMock.sockets.length, 1);
      assert.equal(useStreamingRuntimeStore.getState().layers["stream-1"]?.paused, true);

      // Manually resuming the paused layer connects to its current config.
      act(() => {
        useStreamingRuntimeStore.getState().setLayerPaused("stream-1", false);
      });
      assert.equal(wsMock.sockets.length, 2);
      assert.equal(wsMock.sockets[1]?.url, configB.url);

      // Approving a new config signature before updating allows immediate reconnection.
      act(() => {
        approveStreamAutoConnect("stream-1", configC);
        useAppStore.getState().updateLayer("stream-1", { streaming: configC });
      });
      assert.equal(wsMock.sockets[1]?.closed, true);
      assert.equal(wsMock.sockets.length, 3);
      assert.equal(wsMock.sockets[2]?.url, configC.url);
      assert.equal(useStreamingRuntimeStore.getState().layers["stream-1"]?.paused, false);
    } finally {
      wsMock.restore();
    }
  });

  it("validates streaming URLs before starting a controller and records error status on invalid URLs", () => {
    const wsMock = installFakeWebSocket();
    try {
      const badConfig: StreamingLayerConfig = {
        protocol: "websocket",
        url: "https://wrong-scheme.example.com/live",
      };
      approveStreamAutoConnect("bad-stream", badConfig);
      useAppStore.getState().addLayer(makeStreamingLayer("bad-stream", badConfig));

      render(createElement(StreamingHarness));
      assert.equal(wsMock.sockets.length, 0);
      const rt = useStreamingRuntimeStore.getState().layers["bad-stream"];
      assert.equal(rt?.status, "error");
      assert.ok(rt?.error && rt.error.length > 0);

      // Also validates when resuming a previously paused project-loaded layer with an invalid URL.
      const unapprovedBad: StreamingLayerConfig = {
        protocol: "websocket",
        url: "javascript:alert(1)",
      };
      act(() => {
        useAppStore.getState().addLayer(makeStreamingLayer("bad-project-stream", unapprovedBad));
      });
      assert.equal(wsMock.sockets.length, 0);
      assert.equal(useStreamingRuntimeStore.getState().layers["bad-project-stream"]?.paused, true);

      act(() => {
        useStreamingRuntimeStore.getState().setLayerPaused("bad-project-stream", false);
      });
      assert.equal(wsMock.sockets.length, 0);
      const projectRt = useStreamingRuntimeStore.getState().layers["bad-project-stream"];
      assert.equal(projectRt?.status, "error");
      assert.ok(projectRt?.error && projectRt.error.length > 0);

      // Imported projects with a non-string URL (e.g. null) record error status cleanly without throwing.
      const nullUrlConfig = {
        protocol: "websocket",
        url: null,
      } as unknown as StreamingLayerConfig;
      act(() => {
        useAppStore.getState().addLayer(makeStreamingLayer("null-url-stream", nullUrlConfig));
      });
      act(() => {
        useStreamingRuntimeStore.getState().setLayerPaused("null-url-stream", false);
      });
      assert.equal(wsMock.sockets.length, 0);
      const nullRt = useStreamingRuntimeStore.getState().layers["null-url-stream"];
      assert.equal(nullRt?.status, "error");
      assert.ok(nullRt?.error && nullRt.error.length > 0);
    } finally {
      wsMock.restore();
    }
  });

  it("does not flush temporal-window layers on the 1-second tick while hidden", async () => {
    const wsMock = installFakeWebSocket();
    const prevSetInterval = globalThis.setInterval;
    const prevClearInterval = globalThis.clearInterval;
    let tickCallback: (() => void) | null = null;

    Object.defineProperty(globalThis, "setInterval", {
      configurable: true,
      writable: true,
      value: ((fn: () => void, ms?: number) => {
        if (ms === 1000) {
          tickCallback = fn;
          return 12345 as unknown as ReturnType<typeof setInterval>;
        }
        return prevSetInterval(fn, ms);
      }) as typeof setInterval,
    });
    Object.defineProperty(globalThis, "clearInterval", {
      configurable: true,
      writable: true,
      value: ((id: ReturnType<typeof setInterval>) => {
        if (id === (12345 as unknown as ReturnType<typeof setInterval>)) {
          tickCallback = null;
          return;
        }
        prevClearInterval(id);
      }) as typeof clearInterval,
    });

    try {
      const config: StreamingLayerConfig = {
        protocol: "websocket",
        url: "wss://window.example.com/feed",
        temporalWindowMs: 60_000,
      };
      approveStreamAutoConnect("win-1", config);
      useAppStore.getState().addLayer(makeStreamingLayer("win-1", config, true));

      render(createElement(StreamingHarness));
      assert.equal(wsMock.sockets.length, 1);
      assert.ok(tickCallback);

      // Ingest an entity and wait for the 250ms controller flush to record lastEntityCount = 1.
      wsMock.sockets[0]?.onopen?.();
      wsMock.sockets[0]?.onmessage?.({
        data: JSON.stringify({ id: "e-1", lon: -122.4, lat: 37.8, timestamp: Date.now() }),
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(useStreamingRuntimeStore.getState().layers["win-1"]?.entityCount, 1);

      // While visible and active, the 1-second maintenance tick flushes the layer snapshot.
      const beforeVisibleTick = useAppStore
        .getState()
        .layers.find((l) => l.id === "win-1")?.geojson;
      act(() => {
        tickCallback?.();
      });
      const afterVisibleTick = useAppStore.getState().layers.find((l) => l.id === "win-1")?.geojson;
      assert.notEqual(afterVisibleTick, beforeVisibleTick);

      // Hide the layer without toggling paused: the maintenance tick must NOT flush.
      act(() => {
        useAppStore.getState().updateLayer("win-1", { visible: false });
      });
      assert.equal(useStreamingRuntimeStore.getState().layers["win-1"]?.paused, false);
      const beforeHiddenTick = useAppStore.getState().layers.find((l) => l.id === "win-1")?.geojson;
      act(() => {
        tickCallback?.();
      });
      const afterHiddenTick = useAppStore.getState().layers.find((l) => l.id === "win-1")?.geojson;
      assert.equal(afterHiddenTick, beforeHiddenTick);
    } finally {
      Object.defineProperty(globalThis, "setInterval", {
        configurable: true,
        writable: true,
        value: prevSetInterval,
      });
      Object.defineProperty(globalThis, "clearInterval", {
        configurable: true,
        writable: true,
        value: prevClearInterval,
      });
      wsMock.restore();
    }
  });

  it("resets runtime state on unmount so a replacement project cannot inherit an earlier unpaused stream", () => {
    const wsMock = installFakeWebSocket();
    try {
      const configA: StreamingLayerConfig = {
        protocol: "websocket",
        url: "wss://project-a.example.com/feed",
      };
      const configB: StreamingLayerConfig = {
        protocol: "websocket",
        url: "wss://project-b.example.com/feed",
      };

      useAppStore.getState().newProject({ name: "Project A" });
      approveStreamAutoConnect("stream-shared", configA);
      useAppStore.getState().addLayer(makeStreamingLayer("stream-shared", configA));

      const view = render(createElement(StreamingHarness));
      assert.equal(wsMock.sockets.length, 1);
      assert.equal(useStreamingRuntimeStore.getState().layers["stream-shared"]?.paused, false);

      // Simulate the map error boundary unmounting StreamingLayers, followed by opening
      // another project that contains a streaming layer with the same ID.
      view.unmount();
      assert.equal(wsMock.sockets[0]?.closed, true);
      assert.equal(useStreamingRuntimeStore.getState().layers["stream-shared"], undefined);

      useAppStore.getState().newProject({ name: "Project B" });
      useAppStore.getState().addLayer(makeStreamingLayer("stream-shared", configB));

      render(createElement(StreamingHarness));
      assert.equal(wsMock.sockets.length, 1);
      assert.equal(useStreamingRuntimeStore.getState().layers["stream-shared"]?.paused, true);
    } finally {
      wsMock.restore();
    }
  });

  it("keeps an explicitly paused stream paused across same-project unmount and remount", () => {
    const wsMock = installFakeWebSocket();
    try {
      const config: StreamingLayerConfig = {
        protocol: "websocket",
        url: "wss://same-project.example.com/feed",
      };

      useAppStore.getState().newProject({ name: "Same Project" });
      approveStreamAutoConnect("stream-paused", config);
      useAppStore.getState().addLayer(makeStreamingLayer("stream-paused", config));

      const view = render(createElement(StreamingHarness));
      assert.equal(wsMock.sockets.length, 1);

      act(() => {
        useStreamingRuntimeStore.getState().setLayerPaused("stream-paused", true);
      });
      assert.equal(wsMock.sockets[0]?.closed, true);

      view.unmount();
      render(createElement(StreamingHarness));
      assert.equal(wsMock.sockets.length, 1);
      assert.equal(useStreamingRuntimeStore.getState().layers["stream-paused"]?.paused, true);
    } finally {
      wsMock.restore();
    }
  });
});

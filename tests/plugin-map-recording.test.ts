import { act, fireEvent, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { createElement } from "react";
import type { MapEngine } from "@geolibre/map";
import { PluginManager } from "../packages/plugins/src/plugin-manager";
import type { GeoLibreAppAPI, GeoLibreMapRecordingOptions } from "../packages/plugins/src/types";
import { createFakeMediaRecorder, type FakeRecorder } from "./helpers/fake-video";

const lib = "../apps/geolibre-desktop/src/lib";
const { MapRecordingBusyError, MapRecordingUnsupportedError, recordMapCanvas } = (await import(
  `${lib}/map-recorder`
)) as typeof import("../apps/geolibre-desktop/src/lib/map-recorder");
const { startPluginMapRecording, usePluginRecordingStore } = (await import(
  `${lib}/plugin-map-recording`
)) as typeof import("../apps/geolibre-desktop/src/lib/plugin-map-recording");
const { RecordVideoDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/RecordVideoDialog");
const { PluginRecordingIndicator } =
  await import("../apps/geolibre-desktop/src/components/layout/PluginRecordingIndicator");

type RecordMap = Parameters<typeof recordMapCanvas>[0]["map"];

/** Every MediaRecorder made during a test, and the text drawn into the video. */
let recorders: FakeRecorder[] = [];
let drawnText: string[] = [];
let map: RecordMap;
const globals = globalThis as { MediaRecorder?: unknown };
const originalRecorder = globals.MediaRecorder;

/** The real recorder on fake browser parts: a sized map canvas and a MediaRecorder. */
beforeEach(() => {
  recorders = [];
  drawnText = [];
  const canvas = document.createElement("canvas");
  canvas.width = 800;
  canvas.height = 600;
  const container = document.createElement("div");
  container.className = "maplibregl-map";
  container.append(canvas);
  document.body.append(container);
  map = { getCanvas: () => canvas, getContainer: () => container } as unknown as RecordMap;
  const context = new Proxy({} as Record<string, unknown>, {
    get: (target, key: string) =>
      key in target
        ? target[key]
        : key === "measureText"
          ? () => ({ width: 10 })
          : key === "fillText"
            ? (text: string) => drawnText.push(text)
            : () => undefined,
    set: (target, key: string, value) => {
      target[key] = value;
      return true;
    },
  });
  const prototype = HTMLCanvasElement.prototype as unknown as Record<string, unknown>;
  prototype.getContext = () => context;
  prototype.captureStream = (fps: number) => ({
    fps,
    getTracks: () => [{ stop: () => undefined }],
  });
  globals.MediaRecorder = createFakeMediaRecorder(recorders);
});

afterEach(() => {
  mock.timers.reset();
  map.getContainer().remove();
  globals.MediaRecorder = originalRecorder;
  assert.equal(usePluginRecordingStore.getState().recording, null, "no recording left running");
});

/** A manager with one active plugin per id, on a host with the real recording code. */
function activate(...ids: string[]) {
  const app = {
    startMapRecording: (
      options: GeoLibreMapRecordingOptions | undefined,
      owner: { id: string; name: string; signal: AbortSignal },
    ) => startPluginMapRecording(map, options, owner),
  } as unknown as GeoLibreAppAPI;
  const manager = new PluginManager();
  const apis: GeoLibreAppAPI[] = [];
  for (const id of ids) {
    manager.register({
      id,
      name: `Plugin ${id}`,
      version: "1.0.0",
      activate: (api) => void apis.push(api),
      deactivate: () => undefined,
    });
    manager.activate(id, app);
  }
  return { manager, app, apis };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const isDone = async (promise: Promise<unknown>) => {
  let done = false;
  void promise.then(() => (done = true));
  await settle();
  return done;
};

describe("startMapRecording", () => {
  it("resolves once capture runs, and stop() gives the same take as finished", async () => {
    const { apis } = activate("a");
    const recording = await apis[0]!.startMapRecording!({ fps: 500, title: "Morning peak" });
    assert.equal(recorders.length, 1);
    assert.equal(recorders[0]!.started, true);
    assert.equal(recorders[0]!.stream.fps, 60, "fps is held to the recorder's range");
    assert.equal(await isDone(recording.finished), false);
    await waitFor(() => assert.ok(drawnText.includes("Morning peak")));

    const take = await recording.stop();
    assert.ok(take.blob.size > 0);
    assert.equal(take.extension, "mp4");
    assert.equal(await recording.finished, take);
    assert.equal(await recording.stop(), take, "stop() still works after the end");
  });

  for (const [name, maxSeconds, expected] of [
    ["after maxSeconds", 5, 5],
    ["after 60 seconds by default", undefined, 60],
    ["after 60 seconds for a value that is not a number", Number.NaN, 60],
    ["at the host's cap", Infinity, 120],
  ] as const) {
    it(`stops by itself ${name}`, async () => {
      const { apis } = activate("a");
      mock.timers.enable({ apis: ["setTimeout"] });
      const recording = await apis[0]!.startMapRecording!({ maxSeconds });
      mock.timers.tick(expected * 1000 - 1);
      assert.equal(await isDone(recording.finished), false);
      mock.timers.tick(1);
      const take = await recording.finished;
      assert.ok(take.blob.size > 0);
      assert.equal(await recording.stop(), take);
    });
  }

  it("runs one recording at a time, whoever started it", async () => {
    const { apis } = activate("a", "b");
    const first = await apis[0]!.startMapRecording!();
    await assert.rejects(apis[1]!.startMapRecording!(), MapRecordingBusyError);
    await assert.rejects(apis[0]!.startMapRecording!(), MapRecordingBusyError);
    assert.equal(usePluginRecordingStore.getState().recording?.pluginName, "Plugin a");
    assert.equal(recorders.length, 1);
    await first.stop();

    const second = await apis[1]!.startMapRecording!();
    assert.equal(usePluginRecordingStore.getState().recording?.pluginName, "Plugin b");
    await second.stop();
  });

  it("shares the lock with the Record Video dialog", async () => {
    const { apis } = activate("a");
    const engine = { getRenderSurface: () => map, getMap: () => null } as unknown as MapEngine;
    render(
      createElement(RecordVideoDialog, {
        open: true,
        onOpenChange: () => undefined,
        mapControllerRef: { current: engine },
        recorder: { supported: true, record: recordMapCanvas, save: async () => null },
      }),
    );
    const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

    const recording = await apis[0]!.startMapRecording!();
    click("Record");
    await screen.findByText("The map is already being recorded. Stop that recording first.");
    assert.equal(recorders.length, 1);
    await recording.stop();

    click("Record");
    await screen.findByRole("button", { name: "Stop" });
    await assert.rejects(apis[0]!.startMapRecording!(), MapRecordingBusyError);
    assert.equal(recorders.length, 2);
    click("Stop");
    await screen.findByRole("button", { name: "Save video…" });
    await (await apis[0]!.startMapRecording!()).stop();
  });

  it("stops when the plugin deactivates, and only that plugin's recording", async () => {
    const { manager, app, apis } = activate("a", "b");
    const recording = await apis[0]!.startMapRecording!();
    manager.deactivate("b", app);
    assert.equal(await isDone(recording.finished), false);
    manager.deactivate("a", app);
    assert.ok((await recording.finished).blob.size > 0, "the take is kept");
    await assert.rejects(apis[0]!.startMapRecording!(), /active plugin/);
    assert.equal(recorders.length, 1);
  });

  it("does not start when the plugin deactivates first", async () => {
    const { manager, app, apis } = activate("a");
    const starting = apis[0]!.startMapRecording!();
    manager.deactivate("a", app);
    await assert.rejects(starting, /stopped before it started/);
    assert.equal(recorders.length, 0);
  });

  it("stops when the map renderer changes", async () => {
    const { apis } = activate("a");
    const recording = await apis[0]!.startMapRecording!();
    useAppStore.setState({ primaryRenderer: "cesium" });
    assert.ok((await recording.finished).blob.size > 0);
  });

  it("shows an indicator whose Stop button ends the recording", async () => {
    render(createElement(PluginRecordingIndicator));
    assert.equal(screen.queryByRole("button", { name: "Stop" }), null);
    const { apis } = activate("a");
    let recording!: Awaited<ReturnType<NonNullable<GeoLibreAppAPI["startMapRecording"]>>>;
    await act(async () => {
      recording = await apis[0]!.startMapRecording!();
    });
    assert.equal(screen.getByRole("status").textContent, "Plugin a is recording the map");
    // Only the fullscreen element is shown in fullscreen, so the indicator moves into it.
    const inMap = () =>
      map.getContainer().querySelector("[data-testid=plugin-recording-indicator]") !== null;
    assert.equal(inMap(), false);
    map.getContainer().classList.add("maplibregl-pseudo-fullscreen");
    await waitFor(() => assert.equal(inMap(), true));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      assert.ok((await recording.finished).blob.size > 0);
    });
    assert.equal(screen.queryByRole("button", { name: "Stop" }), null);
  });

  it("does not start on a renderer that is replaced while the recorder loads", async () => {
    const { apis } = activate("a");
    const starting = apis[0]!.startMapRecording!();
    useAppStore.setState({ primaryRenderer: "cesium" });
    await assert.rejects(starting, /stopped before it started/);
    assert.equal(recorders.length, 0);
  });

  it("does not start when the map canvas detaches while the recorder loads", async () => {
    const { apis } = activate("a");
    const starting = apis[0]!.startMapRecording!();
    map.getCanvas().remove();
    await assert.rejects(starting, /not ready/);
    assert.equal(recorders.length, 0);
  });

  it("stops when the renderer rebuilds its map", async () => {
    const { apis } = activate("a");
    const recording = await apis[0]!.startMapRecording!();
    map.getCanvas().remove();
    assert.ok((await recording.finished).blob.size > 0);
  });

  it("rejects both promises when the encoder fails, and frees the lock", async () => {
    const { apis } = activate("a");
    const Working = createFakeMediaRecorder(recorders);
    let fail = () => {};
    globals.MediaRecorder = class extends Working {
      override start() {
        super.start();
        fail = () =>
          (this.onerror as unknown as (event: object) => void)({ error: { message: "x" } });
      }
    };
    // The first recording's plugin never looks at the result.
    await apis[0]!.startMapRecording!();
    fail();
    await waitFor(() => assert.equal(usePluginRecordingStore.getState().recording, null));
    const recording = await apis[0]!.startMapRecording!();
    fail();
    await assert.rejects(recording.finished, /Recording failed/);
    await assert.rejects(recording.stop(), /Recording failed/);
  });

  it("rejects, and frees the lock, where the map cannot be recorded", async () => {
    const { apis } = activate("a");
    const working = globals.MediaRecorder;
    globals.MediaRecorder = undefined;
    await assert.rejects(apis[0]!.startMapRecording!(), MapRecordingUnsupportedError);
    globals.MediaRecorder = working;
    await (await apis[0]!.startMapRecording!()).stop();
  });

  it("is not offered where the host has none", () => {
    let seen: GeoLibreAppAPI | undefined;
    const manager = new PluginManager();
    manager.register({
      id: "x",
      name: "X",
      version: "1.0.0",
      activate: (api) => void (seen = api),
      deactivate: () => undefined,
    });
    manager.activate("x", {} as GeoLibreAppAPI);
    assert.equal(seen?.startMapRecording, undefined);
  });
});

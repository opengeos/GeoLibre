import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { tool } from "@strands-agents/sdk";
import { TileType } from "pmtiles";
import { z } from "zod";
import {
  DEFAULT_LAYER_STYLE,
  getExternalNativePaintBridge,
  registerS3UrlSigner,
  unsignedSourceUrl,
  useAppStore,
} from "@geolibre/core";
import type { MapEngine } from "@geolibre/map";
import { createPMTilesStoreLayer, remotePMTilesArchive } from "@geolibre/map/pmtiles-layer";
import { tileRequestHeadersFor } from "@geolibre/map/tile-request-headers";
import { createAppAPI, type AppApiHost } from "../apps/geolibre-desktop/src/lib/app-api";
import { GEOMETRY_EDIT_QUEUE_WAIT_MS } from "../apps/geolibre-desktop/src/lib/geometry-edit-session";
import {
  listAssistantToolEntries,
  registerAssistantGuidance,
  registerAssistantTool,
  registerAssistantToolSpec,
  unregisterAssistantToolsByOwner,
} from "../packages/plugins/src/assistant-tool-registry";
import {
  closeFloatingPanel,
  getOpenFloatingPanels,
  openFloatingPanel,
  registerFloatingPanel,
  unregisterFloatingPanel,
} from "../packages/plugins/src/floating-panel-registry";
import {
  registerMenuContribution,
  unregisterMenuContribution,
} from "../packages/plugins/src/menu-contribution-registry";
import {
  registerFileHandler,
  unregisterFileHandler,
} from "../packages/plugins/src/file-handler-registry";
import { GEO_EDITOR_PLUGIN_ID } from "../packages/plugins/src/plugin-ids";
import {
  PLUGIN_API_VERSION,
  PluginApiIncompatibleError,
} from "../packages/plugins/src/plugin-api-version";
import { PluginManager } from "../packages/plugins/src/plugin-manager";
import {
  closeRightPanel,
  collapseRightPanel,
  getActiveRightPanel,
  getActiveRightPanelDock,
  openRightPanel,
  registerRightPanel,
  setActiveRightPanelDock,
  unregisterRightPanel,
} from "../packages/plugins/src/right-panel-registry";
import {
  registerToolbarMenu,
  unregisterToolbarMenu,
} from "../packages/plugins/src/toolbar-menu-registry";
import type {
  GeoLibreActiveMapTool,
  GeoLibreAppAPI,
  GeoLibreEditSessionChange,
  GeoLibrePlugin,
} from "../packages/plugins/src/types";

// Contract tests for the plugin API object (`GeoLibreAppAPI`) the host hands to
// every plugin. `createAppAPI` takes the `@geolibre/plugins` barrel services and
// the plugin manager through `AppApiHost`, so the real implementation runs here
// with fakes and the real (node-loadable) UI registries.

type AppAPI = ReturnType<typeof createAppAPI>;

// Compile-time half of the contract (checked by `npm run typecheck:tests`):
// the host object must be assignable to the public interface and must declare
// every member of it, optional ones included.
type MissingMembers = Exclude<keyof GeoLibreAppAPI, keyof AppAPI>;
const noMissingMembers: [MissingMembers] extends [never] ? true : MissingMembers = true;
void noMissingMembers;
const assignable = (api: AppAPI): GeoLibreAppAPI => api;
void assignable;

/**
 * Reads the member names declared on `GeoLibreAppAPI` from its source, so the
 * runtime check below follows the interface instead of a hand-kept copy.
 *
 * @returns The interface's member names, in declaration order.
 */
function declaredAppApiMembers(): string[] {
  const source = readFileSync(new URL("../packages/plugins/src/types.ts", import.meta.url), "utf8");
  const start = source.indexOf("export interface GeoLibreAppAPI {");
  assert.ok(start >= 0, "GeoLibreAppAPI interface not found in types.ts");
  const end = source.indexOf("\n}\n", start);
  const body = source.slice(start, end);
  return [...body.matchAll(/^ {2}([A-Za-z_]\w*)\??\s*[:(<]/gm)].map((match) => match[1]);
}

/** Members only the desktop (Tauri) runtime provides; undefined in a browser. */
const DESKTOP_ONLY_MEMBERS = new Set([
  "nativeFetch",
  "downloadRemoteFile",
  "pickDownloadFolder",
  "writeFileToFolder",
  "pickVectorFilesWithSidecars",
  "readAllowedFile",
]);
/** Members that are objects rather than functions. */
const OBJECT_MEMBERS = new Set(["credentials"]);

interface HostCalls {
  activate: string[];
  deactivate: string[];
  persisted: string[];
  errors: Array<{ pluginId: string; action: string; message: string }>;
  credentials: Array<[string, ...unknown[]]>;
  cesiumSceneArgs: unknown[];
}

/**
 * Builds an {@link AppApiHost} from recording fakes plus the real UI registries.
 *
 * @param overrides - Members to replace.
 * @returns The host and the calls it recorded.
 */
function fakeHost(overrides: Partial<AppApiHost> = {}): { host: AppApiHost; calls: HostCalls } {
  const calls: HostCalls = {
    activate: [],
    deactivate: [],
    persisted: [],
    errors: [],
    credentials: [],
    cesiumSceneArgs: [],
  };
  const active = new Set<string>();
  const unused = (name: string) => () => {
    throw new Error(`${name} should not be called by this test`);
  };
  const host = {
    plugins: {
      activate: (id: string) => {
        calls.activate.push(id);
        active.add(id);
        return true;
      },
      deactivate: (id: string) => {
        calls.deactivate.push(id);
        active.delete(id);
      },
      isActive: (id: string) => active.has(id),
      applyPluginState: () => true,
      subscribe: () => () => undefined,
    },
    projectPluginStateSnapshot: () => ({ active: [...active] }),
    persistProjectPluginState: (previousJson: string) => {
      calls.persisted.push(previousJson);
    },
    reportPluginError: (pluginId: string, action: string, error: unknown) => {
      calls.errors.push({ pluginId, action, message: (error as Error).message });
    },
    bindTemporalLayer: () => true,
    buildProjectSnapshot: unused("buildProjectSnapshot"),
    credentials: {
      get: (name: string, ownerPluginId?: string) => {
        calls.credentials.push(["get", name, ownerPluginId]);
        return `secret:${ownerPluginId}:${name}`;
      },
      set: (name: string, value: string, ownerPluginId?: string) => {
        calls.credentials.push(["set", name, value, ownerPluginId]);
        return true;
      },
      location: () => "browser" as const,
    },
    i18n: {
      language: "en",
      t: (_key: string, options: { defaultValue: string }) => options.defaultValue,
      on: () => undefined,
      off: () => undefined,
    },
    getCesiumScene: (engine: unknown) => {
      calls.cesiumSceneArgs.push(engine);
      return null;
    },
    getPrimaryCesiumControlHost: () => null,
    addRasterToMap: unused("addRasterToMap"),
    openControlPanel: unused("openControlPanel"),
    closeControlPanel: unused("closeControlPanel"),
    isControlPanelVisible: () => false,
    readRasterWindow: unused("readRasterWindow"),
    setRasterRenderEngine: unused("setRasterRenderEngine"),
    addZarrRasterLayer: unused("addZarrRasterLayer"),
    queryZarrLayer: unused("queryZarrLayer"),
    setZarrLayerSelector: unused("setZarrLayerSelector"),
    registerTemporalLayer: () => () => undefined,
    unregisterTemporalLayer: () => undefined,
    getTimelineState: () => null,
    onTimelineChange: () => () => undefined,
    setTimelineTime: () => false,
    setTimelinePlaying: () => false,
    setTimelineRange: () => false,
    clearTimelineRange: () => false,
    setTimelineGranularity: () => false,
    setPluginDeckLayers: () => undefined,
    startPluginMapRecording: unused("startPluginMapRecording"),
    queryOvertureFeatures: unused("queryOvertureFeatures"),
    registerRightPanel,
    unregisterRightPanel,
    openRightPanel,
    collapseRightPanel,
    closeRightPanel,
    getActiveRightPanel,
    setActiveRightPanelDock,
    getActiveRightPanelDock,
    registerAssistantTool,
    registerAssistantToolSpec,
    registerAssistantGuidance,
    registerToolbarMenu,
    unregisterToolbarMenu,
    registerMenuContribution,
    unregisterMenuContribution,
    registerFileHandler,
    unregisterFileHandler,
    registerFloatingPanel,
    unregisterFloatingPanel,
    openFloatingPanel,
    closeFloatingPanel,
    getOpenFloatingPanels,
    getGeometryEditTargetLayerId: () => null,
    getLastGeometryEditEnd: () => null,
    subscribeGeometryEdit: () => () => undefined,
    isPluginEngineSupported: () => true,
    maplibreGeoEditorPlugin: {},
    startLayerGeometryEdit: unused("startLayerGeometryEdit"),
    addLidarLayerFromUrl: unused("addLidarLayerFromUrl"),
    addLidarLayerFromBytes: unused("addLidarLayerFromBytes"),
    ...overrides,
  } as unknown as AppApiHost;
  return { host, calls };
}

/** A ref the way `useRef<MapEngine | null>(null)` hands it out. */
function engineRef(engine: Partial<MapEngine> | null = null): { current: MapEngine | null } {
  return { current: engine as MapEngine | null };
}

/** Whether a member value has the kind the contract requires. */
function kindOf(value: unknown): string {
  if (value === undefined) return "missing";
  return typeof value === "function" ? "function" : typeof value;
}

describe("plugin app API contract", () => {
  beforeEach(() => {
    useAppStore.getState().newProject({ name: "App API contract" });
  });

  it("parses a plausible member list from the GeoLibreAppAPI interface", () => {
    const members = declaredAppApiMembers();
    // A guard on the parser itself: if the interface's formatting changes and
    // the regex stops matching, the contract checks below would pass vacuously.
    assert.ok(members.length > 80, `only ${members.length} members parsed`);
    for (const name of ["setBasemap", "addGeoJsonLayer", "credentials", "getMap"]) {
      assert.ok(members.includes(name), `${name} not parsed from GeoLibreAppAPI`);
    }
  });

  it("provides every declared member with the right kind in the browser", () => {
    const api = createAppAPI(engineRef(), fakeHost().host) as unknown as Record<string, unknown>;
    const wrong: string[] = [];
    for (const name of declaredAppApiMembers()) {
      const expected = DESKTOP_ONLY_MEMBERS.has(name)
        ? "missing"
        : OBJECT_MEMBERS.has(name)
          ? "object"
          : "function";
      const actual = kindOf(api[name]);
      if (actual !== expected) wrong.push(`${name}: expected ${expected}, got ${actual}`);
    }
    assert.deepEqual(wrong, []);
    assert.equal((api.getPluginApiVersion as () => string)(), PLUGIN_API_VERSION);
  });

  it("adds the desktop-only members inside the Tauri runtime", () => {
    const globals = globalThis as { window?: unknown };
    const previous = globals.window;
    globals.window = { __TAURI_INTERNALS__: {} };
    try {
      const api = createAppAPI(engineRef(), fakeHost().host);
      assert.equal(typeof api.nativeFetch, "function");
      assert.equal(typeof api.downloadRemoteFile, "function");
      assert.equal(typeof api.pickDownloadFolder, "function");
      assert.equal(typeof api.pickVectorFilesWithSidecars, "function");
      assert.equal(typeof api.readAllowedFile, "function");
    } finally {
      if (previous === undefined) delete globals.window;
      else globals.window = previous;
    }
  });

  it("exposes nothing beyond the public interface", () => {
    const declared = new Set(declaredAppApiMembers());
    const api = createAppAPI(engineRef(), fakeHost().host);
    const extra = Object.keys(api).filter((name) => !declared.has(name));
    assert.deepEqual(extra, []);
  });
});

describe("plugin app API map recording", () => {
  it("records the current map for the owner the plugin scope injects", async () => {
    const calls: unknown[][] = [];
    const { host } = fakeHost({
      startPluginMapRecording: (async (...args: unknown[]) => {
        calls.push(args);
        return "recording";
      }) as unknown as AppApiHost["startPluginMapRecording"],
    });
    const surface = {};
    const api = createAppAPI(engineRef({ getRenderSurface: () => surface as never }), host);
    const start = api.startMapRecording as unknown as (...args: unknown[]) => Promise<unknown>;
    const options = { fps: 24 };
    const owner = { id: "a", name: "A", signal: new AbortController().signal };
    assert.equal(await start(options, owner), "recording");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]![0], surface);
    assert.equal(calls[0]![1], options);
    assert.equal(calls[0]![2], owner);
    await assert.rejects(start(options), /Only a plugin/);
    assert.equal(calls.length, 1);
  });
});

describe("plugin app API built-in control panels", () => {
  it("opens, closes, and queries every panel through the host with the live app", () => {
    const calls: unknown[][] = [];
    const visible = new Set<string>();
    const { host } = fakeHost({
      openControlPanel: (app, id, options) => {
        calls.push(["open", app, id, options]);
        visible.add(id);
      },
      closeControlPanel: (app, id) => {
        calls.push(["close", app, id]);
        visible.delete(id);
      },
      isControlPanelVisible: (id) => visible.has(id),
    });
    const api = createAppAPI(engineRef(), host);
    for (const id of ["bookmark", "search", "measure", "minimap", "print"] as const) {
      assert.equal(api.isControlPanelVisible(id), false);
      api.openControlPanel(id);
      assert.equal(api.isControlPanelVisible(id), true);
      assert.deepEqual(calls.at(-1), ["open", api, id, undefined]);
      api.closeControlPanel(id);
      assert.equal(api.isControlPanelVisible(id), false);
      assert.deepEqual(calls.at(-1), ["close", api, id]);
    }
    const options = { zoomOffset: -6, width: 320, height: 220 };
    api.openControlPanel("minimap", options);
    assert.deepEqual(calls.at(-1), ["open", api, "minimap", options]);
  });
});

describe("plugin app API map tools", () => {
  beforeEach(() => {
    useAppStore.getState().newProject({ name: "App API map tools" });
  });

  it("reports live tool transitions, gives feature selection precedence, and unsubscribes", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const events: Array<GeoLibreActiveMapTool> = [];
    assert.equal(api.getActiveMapTool(), null);
    const unsubscribe = api.onActiveMapToolChange((activeTool) => events.push(activeTool));

    useAppStore.getState().setIdentifyLayer("first");
    assert.equal(api.getActiveMapTool(), "identify");
    useAppStore.getState().setIdentifyLayer("second");
    assert.deepEqual(events, ["identify"]);

    useAppStore.getState().setFeatureSelectionActive(true);
    assert.equal(api.getActiveMapTool(), "feature-selection");
    useAppStore.getState().setIdentifyLayer(null);
    assert.deepEqual(events, ["identify", "feature-selection"]);

    useAppStore.getState().setFeatureSelectionActive(false);
    assert.equal(api.getActiveMapTool(), null);
    assert.deepEqual(events, ["identify", "feature-selection", null]);
    unsubscribe();

    useAppStore.getState().setIdentifyLayer("after-unsubscribe");
    assert.deepEqual(events, ["identify", "feature-selection", null]);
  });

  it("reports the GeoEditor while its plugin is active, below Identify and selection", async () => {
    const manager = new PluginManager();
    manager.register({
      id: GEO_EDITOR_PLUGIN_ID,
      name: "GeoEditor",
      version: "0.0.0",
      activate: () => undefined,
      deactivate: () => undefined,
    });
    const api = createAppAPI(undefined, fakeHost({ plugins: manager }).host);
    const events: Array<GeoLibreActiveMapTool> = [];
    const unsubscribe = api.onActiveMapToolChange((activeTool) => events.push(activeTool));

    await manager.activate(GEO_EDITOR_PLUGIN_ID, api as unknown as GeoLibreAppAPI);
    assert.equal(api.getActiveMapTool(), "geo-editor");
    assert.deepEqual(events, ["geo-editor"]);

    useAppStore.getState().setIdentifyLayer("points");
    assert.equal(api.getActiveMapTool(), "identify");
    useAppStore.getState().setFeatureSelectionActive(true);
    assert.equal(api.getActiveMapTool(), "feature-selection");
    useAppStore.getState().setFeatureSelectionActive(false);
    useAppStore.getState().setIdentifyLayer(null);
    assert.equal(api.getActiveMapTool(), "geo-editor");

    manager.deactivate(GEO_EDITOR_PLUGIN_ID, api as unknown as GeoLibreAppAPI);
    assert.equal(api.getActiveMapTool(), null);
    assert.deepEqual(events, [
      "geo-editor",
      "identify",
      "feature-selection",
      "identify",
      "geo-editor",
      null,
    ]);
    unsubscribe();

    await manager.activate(GEO_EDITOR_PLUGIN_ID, api as unknown as GeoLibreAppAPI);
    assert.equal(events.length, 6);
  });
});

/** A GeoEditor session a test drives by hand, through the host's hooks. */
function fakeEditSessions() {
  let layerId: string | null = null;
  let lastEnd: { layerId: string; saved: boolean } | null = null;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    host: {
      getGeometryEditTargetLayerId: () => layerId,
      getLastGeometryEditEnd: () => lastEnd,
      subscribeGeometryEdit: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    start(id: string) {
      if (layerId) this.end(true);
      layerId = id;
      notify();
    },
    end(saved: boolean) {
      if (layerId) lastEnd = { layerId, saved };
      layerId = null;
      notify();
    },
    // Ends the open session without recording how it ended.
    endWithoutRecord() {
      layerId = null;
      notify();
    },
    // Ends the open session and starts another on the same layer, notifying
    // once for both.
    restartInOneNotification(saved: boolean) {
      if (layerId) lastEnd = { layerId, saved };
      notify();
    },
  };
}

const EMPTY_COLLECTION: GeoJSON.FeatureCollection = { type: "FeatureCollection", features: [] };

describe("plugin app API edit sessions", () => {
  beforeEach(() => {
    useAppStore.getState().newProject({ name: "App API edit sessions" });
  });

  it("reports sessions starting and ending, saved or not, and unsubscribes", () => {
    const sessions = fakeEditSessions();
    const api = createAppAPI(undefined, fakeHost(sessions.host).host);
    const changes: GeoLibreEditSessionChange[] = [];
    const unsubscribe = api.onEditSessionChange((change) => changes.push(change));

    sessions.start("roads");
    assert.equal(api.getEditSessionLayerId(), "roads");
    sessions.end(true);
    sessions.start("rivers");
    sessions.end(false);
    unsubscribe();
    sessions.start("after-unsubscribe");

    assert.equal(api.getEditSessionLayerId(), "after-unsubscribe");
    assert.deepEqual(changes, [
      { layerId: "roads", state: "started" },
      { layerId: "roads", state: "ended", saved: true },
      { layerId: "rivers", state: "started" },
      { layerId: "rivers", state: "ended", saved: false },
    ]);
  });

  it("reports the old session ending before the new one starts on a switch", () => {
    const sessions = fakeEditSessions();
    const api = createAppAPI(undefined, fakeHost(sessions.host).host);
    sessions.start("roads");
    const changes: GeoLibreEditSessionChange[] = [];
    api.onEditSessionChange((change) => changes.push(change));

    sessions.start("rivers");

    assert.deepEqual(changes, [
      { layerId: "roads", state: "ended", saved: true },
      { layerId: "rivers", state: "started" },
    ]);
  });

  it("reports a session that ends and restarts on the same layer in one notification", () => {
    const sessions = fakeEditSessions();
    const api = createAppAPI(undefined, fakeHost(sessions.host).host);
    sessions.start("roads");
    const changes: GeoLibreEditSessionChange[] = [];
    api.onEditSessionChange((change) => changes.push(change));

    sessions.restartInOneNotification(true);

    assert.deepEqual(changes, [
      { layerId: "roads", state: "ended", saved: true },
      { layerId: "roads", state: "started" },
    ]);
  });

  it("doesn't report an earlier session's save for a session that ended without a record", () => {
    const sessions = fakeEditSessions();
    const api = createAppAPI(undefined, fakeHost(sessions.host).host);
    sessions.start("roads");
    sessions.end(true);
    sessions.start("roads");
    const changes: GeoLibreEditSessionChange[] = [];
    api.onEditSessionChange((change) => changes.push(change));

    sessions.endWithoutRecord();

    assert.deepEqual(changes, [{ layerId: "roads", state: "ended", saved: false }]);
  });

  it("still reports the new session to a callback that threw on the old one's end", () => {
    const sessions = fakeEditSessions();
    const api = createAppAPI(undefined, fakeHost(sessions.host).host);
    sessions.start("roads");
    const changes: GeoLibreEditSessionChange[] = [];
    api.onEditSessionChange((change) => {
      changes.push(change);
      if (change.state === "ended") throw new Error("plugin bug");
    });
    const originalConsoleError = console.error;
    console.error = () => undefined;
    try {
      sessions.restartInOneNotification(true);
      sessions.start("rivers");
    } finally {
      console.error = originalConsoleError;
    }

    assert.deepEqual(changes, [
      { layerId: "roads", state: "ended", saved: true },
      { layerId: "roads", state: "started" },
      { layerId: "roads", state: "ended", saved: true },
      { layerId: "rivers", state: "started" },
    ]);
  });

  it("runs overlapping starts one after another", async () => {
    const manager = new PluginManager();
    manager.register({
      id: GEO_EDITOR_PLUGIN_ID,
      name: "GeoEditor",
      version: "0.0.0",
      activate: () => undefined,
      deactivate: () => undefined,
    });
    const steps: string[] = [];
    const api = createAppAPI(
      undefined,
      fakeHost({
        plugins: manager,
        startLayerGeometryEdit: async (_app: GeoLibreAppAPI, layerId: string) => {
          steps.push(`begin ${layerId}`);
          await new Promise((resolve) => setTimeout(resolve, 5));
          steps.push(`end ${layerId}`);
          return true;
        },
      }).host,
    );

    const roads = api.addGeoJsonLayer("Roads", EMPTY_COLLECTION);
    const rivers = api.addGeoJsonLayer("Rivers", EMPTY_COLLECTION);

    const results = await Promise.all([api.startEditSession(roads), api.startEditSession(rivers)]);

    assert.deepEqual(results, [true, true]);
    assert.deepEqual(steps, [`begin ${roads}`, `end ${roads}`, `begin ${rivers}`, `end ${rivers}`]);
  });

  it("gives up waiting behind a start that never finishes, without running alongside it", async () => {
    const manager = new PluginManager();
    manager.register({
      id: GEO_EDITOR_PLUGIN_ID,
      name: "GeoEditor",
      version: "0.0.0",
      activate: () => undefined,
      deactivate: () => undefined,
    });
    let releaseStuckStart!: (started: boolean) => void;
    const ran: string[] = [];
    const api = createAppAPI(
      undefined,
      fakeHost({
        plugins: manager,
        startLayerGeometryEdit: (_app: GeoLibreAppAPI, layerId: string) => {
          ran.push(layerId);
          return ran.length === 1
            ? new Promise<boolean>((resolve) => {
                releaseStuckStart = resolve;
              })
            : Promise.resolve(true);
        },
      }).host,
    );
    const stuck = api.addGeoJsonLayer("Stuck", EMPTY_COLLECTION);
    const later = api.addGeoJsonLayer("Later", EMPTY_COLLECTION);
    const flush = () => new Promise((resolve) => setImmediate(resolve));

    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const stuckStart = api.startEditSession(stuck);
      const waitingStart = api.startEditSession(later);
      await flush();
      mock.timers.tick(GEOMETRY_EDIT_QUEUE_WAIT_MS);
      assert.equal(await waitingStart, false);
      assert.deepEqual(ran, [stuck], "the waiting start never ran alongside the stuck one");

      releaseStuckStart(true);
      assert.equal(await stuckStart, true);
      assert.equal(await api.startEditSession(later), true);
      assert.deepEqual(ran, [stuck, later]);
    } finally {
      mock.timers.reset();
    }
  });

  it("starts a session, activating the GeoEditor first", async () => {
    const manager = new PluginManager();
    manager.register({
      id: GEO_EDITOR_PLUGIN_ID,
      name: "GeoEditor",
      version: "0.0.0",
      activate: () => undefined,
      deactivate: () => undefined,
    });
    const started: string[] = [];
    const api = createAppAPI(
      undefined,
      fakeHost({
        plugins: manager,
        startLayerGeometryEdit: async (_app: GeoLibreAppAPI, layerId: string) => {
          started.push(layerId);
          return true;
        },
      }).host,
    );

    const roads = api.addGeoJsonLayer("Roads", EMPTY_COLLECTION);

    assert.equal(await api.startEditSession(roads), true);
    assert.equal(manager.isActive(GEO_EDITOR_PLUGIN_ID), true);
    assert.deepEqual(started, [roads]);
  });

  it("reports false when the GeoEditor can't be activated", async () => {
    const manager = new PluginManager();
    manager.register({
      id: GEO_EDITOR_PLUGIN_ID,
      name: "GeoEditor",
      version: "0.0.0",
      activate: () => {
        throw new Error("the editor's packages failed to load");
      },
      deactivate: () => undefined,
    });
    const started: string[] = [];
    const api = createAppAPI(
      undefined,
      fakeHost({
        plugins: manager,
        startLayerGeometryEdit: async (_app: GeoLibreAppAPI, layerId: string) => {
          started.push(layerId);
          return true;
        },
      }).host,
    );
    const roads = api.addGeoJsonLayer("Roads", EMPTY_COLLECTION);

    assert.equal(await api.startEditSession(roads), false);
    assert.deepEqual(started, [], "no session starts without the editor");
  });

  it("reports false when starting the session throws", async () => {
    const manager = new PluginManager();
    manager.register({
      id: GEO_EDITOR_PLUGIN_ID,
      name: "GeoEditor",
      version: "0.0.0",
      activate: () => undefined,
      deactivate: () => undefined,
    });
    const api = createAppAPI(
      undefined,
      fakeHost({
        plugins: manager,
        startLayerGeometryEdit: async () => {
          throw new Error("restoring the sketches failed");
        },
      }).host,
    );
    const roads = api.addGeoJsonLayer("Roads", EMPTY_COLLECTION);
    const originalConsoleError = console.error;
    console.error = () => undefined;
    try {
      assert.equal(await api.startEditSession(roads), false);
    } finally {
      console.error = originalConsoleError;
    }
  });

  it("refuses a layer that doesn't exist without activating the GeoEditor", async () => {
    const manager = new PluginManager();
    manager.register({
      id: GEO_EDITOR_PLUGIN_ID,
      name: "GeoEditor",
      version: "0.0.0",
      activate: () => undefined,
      deactivate: () => undefined,
    });
    const api = createAppAPI(undefined, fakeHost({ plugins: manager }).host);

    assert.equal(await api.startEditSession("missing"), false);
    assert.equal(manager.isActive(GEO_EDITOR_PLUGIN_ID), false);
  });

  it("refuses to start on an unsupported renderer, or when the layer can't be edited", async () => {
    const unsupported = createAppAPI(
      undefined,
      fakeHost({ isPluginEngineSupported: () => false }).host,
    );
    const roads = unsupported.addGeoJsonLayer("Roads", EMPTY_COLLECTION);
    assert.equal(await unsupported.startEditSession(roads), false);

    const manager = new PluginManager();
    manager.register({
      id: GEO_EDITOR_PLUGIN_ID,
      name: "GeoEditor",
      version: "0.0.0",
      activate: () => undefined,
      deactivate: () => undefined,
    });
    const notEditable = createAppAPI(
      undefined,
      fakeHost({ plugins: manager, startLayerGeometryEdit: async () => false }).host,
    );
    const tiles = notEditable.addTileLayer("Tiles", "https://tiles.example.com/{z}/{x}/{y}.png");
    assert.equal(await notEditable.startEditSession(tiles), false);
  });
});

describe("plugin app API S3 URL resolution", () => {
  afterEach(() => registerS3UrlSigner(null));

  it("presigns covered buckets, reads others anonymously, and leaves other URLs alone", async () => {
    const signed: string[] = [];
    registerS3UrlSigner({
      covers: (bucket) => bucket === "private",
      connections: () => [],
      presign: async (location) => {
        signed.push(`${location.bucket}/${location.key}`);
        return {
          href: `https://private.s3.amazonaws.com/${location.key}?X-Amz-Signature=sig`,
          expiresAt: Date.now() + 60_000,
        };
      },
    });
    const api = createAppAPI(undefined, fakeHost().host);

    const href = await api.resolveReadableUrl("s3://private/datasets/a/index.json");
    assert.equal(
      href,
      "https://private.s3.amazonaws.com/datasets/a/index.json?X-Amz-Signature=sig",
    );
    // The host remembers the source, so nothing it saves keeps the signature.
    assert.equal(unsignedSourceUrl(href), "s3://private/datasets/a/index.json");
    assert.equal(
      await api.resolveReadableUrl("s3://public-bucket/x/tile.bin"),
      "https://public-bucket.s3.amazonaws.com/x/tile.bin",
    );
    assert.equal(
      await api.resolveReadableUrl(" https://example.com/a.json "),
      "https://example.com/a.json",
    );
    assert.deepEqual(signed, ["private/datasets/a/index.json"]);
  });

  it("rejects a missing URL and passes credential failures through", async () => {
    registerS3UrlSigner({
      covers: () => true,
      connections: () => [],
      presign: async () => {
        throw new Error("The SSO session has expired.");
      },
    });
    const api = createAppAPI(undefined, fakeHost().host);
    await assert.rejects(api.resolveReadableUrl("  "), /non-empty string/);
    await assert.rejects(api.resolveReadableUrl(42 as unknown as string), /non-empty string/);
    await assert.rejects(api.resolveReadableUrl("s3://private/a.json"), /SSO session has expired/);
    await assert.rejects(
      api.resolveReadableUrl("s3://private/a.json", {} as AbortSignal),
      /must be an AbortSignal/,
    );
  });

  it("never returns a URL once the signal aborts", async () => {
    let presigned = 0;
    let finishLookup: () => void = () => undefined;
    registerS3UrlSigner({
      covers: () => true,
      connections: () => [],
      // A credential lookup that ignores the signal, like an SSO refresh.
      presign: async (location) => {
        presigned += 1;
        await new Promise<void>((resolve) => (finishLookup = resolve));
        return { href: `https://b.s3.amazonaws.com/${location.key}?sig`, expiresAt: Infinity };
      },
    });
    const api = createAppAPI(undefined, fakeHost().host);

    await assert.rejects(
      api.resolveReadableUrl("s3://private/a.json", AbortSignal.abort()),
      (error: Error) => error.name === "AbortError",
    );
    assert.equal(presigned, 0);

    const controller = new AbortController();
    const pending = api.resolveReadableUrl("s3://private/a.json", controller.signal);
    await Promise.resolve();
    controller.abort();
    // Rejects while the lookup is still pending, not once it finishes.
    await assert.rejects(pending, (error: Error) => error.name === "AbortError");
    finishLookup();
    assert.equal(presigned, 1);
    // null means no signal, as an optional argument usually does in JS.
    assert.equal(
      await api.resolveReadableUrl(" https://example.com/a.json", null as unknown as AbortSignal),
      "https://example.com/a.json",
    );
  });
});

describe("plugin app API point clouds", () => {
  beforeEach(() => {
    useAppStore.getState().newProject({ name: "App API point clouds" });
  });

  /** A layer like the one the LiDAR control's load handler adds. */
  const addStoreLayer = (name: string) =>
    useAppStore.getState().addGeoJsonLayer(name, { type: "FeatureCollection", features: [] });
  const layerName = (id: string) =>
    useAppStore.getState().layers.find((layer) => layer.id === id)?.name;

  it("streams a URL through the shared LiDAR control and names the layer", async () => {
    const calls: unknown[][] = [];
    const { host } = fakeHost({
      addLidarLayerFromUrl: async (app, url, options) => {
        calls.push([app, url, options]);
        return addStoreLayer("survey.copc.laz");
      },
    });
    const api = createAppAPI(undefined, host);

    const id = await api.addPointCloudLayer("  https://example.com/survey.copc.laz ", {
      name: "Survey",
    });
    assert.deepEqual(calls, [[api, "https://example.com/survey.copc.laz", { fit: true }]]);
    assert.equal(layerName(id), "Survey");

    const kept = await api.addPointCloudLayer("https://example.com/survey.copc.laz", {
      zoomTo: false,
    });
    assert.deepEqual(calls[1]?.[2], { fit: false });
    // Without a name the layer keeps the one the LiDAR control gave it.
    assert.equal(layerName(kept), "survey.copc.laz");
  });

  it("loads bytes and files under their file name", async () => {
    const calls: { bytes: unknown; options: unknown }[] = [];
    const { host } = fakeHost({
      addLidarLayerFromBytes: async (_app, bytes, options) => {
        calls.push({ bytes, options });
        return addStoreLayer(options.name);
      },
    });
    const api = createAppAPI(undefined, host);

    const buffer = new ArrayBuffer(8);
    await api.addPointCloudLayer(buffer, { fileName: "tile.laz" });
    const view = calls[0]?.bytes;
    assert.ok(view instanceof Uint8Array && view.buffer === buffer, "bytes are viewed, not copied");
    assert.deepEqual(calls[0]?.options, { name: "tile.laz", fileName: "tile.laz", fit: true });

    const file = new File([new Uint8Array(4)], "tile.copc.laz");
    await api.addPointCloudLayer(file, { name: "Tile", zoomTo: false });
    assert.equal(calls[1]?.bytes, file, "a File is passed through so a COPC streams");
    assert.deepEqual(calls[1]?.options, { name: "Tile", fileName: "tile.copc.laz", fit: false });
  });

  it("rejects sources and options it cannot load, before touching the LiDAR control", async () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const bytes = new Uint8Array(4);
    const cases: [string, () => Promise<string>, RegExp][] = [
      ["an empty URL", () => api.addPointCloudLayer("  "), /URL is empty/],
      ["bytes without a file name", () => api.addPointCloudLayer(bytes), /options\.fileName/],
      [
        "a file name that is not a point cloud",
        () => api.addPointCloudLayer(bytes, { fileName: "tile.tif" }),
        /not a point cloud file name/,
      ],
      [
        "a name that is not a string",
        () => api.addPointCloudLayer(bytes, { fileName: "a.las", name: 7 as unknown as string }),
        /options\.name must be a string/,
      ],
      [
        "a source of another type",
        () => api.addPointCloudLayer({} as unknown as string),
        /must be a URL, a File/,
      ],
    ];
    for (const [label, call, message] of cases) {
      await assert.rejects(call, message, label);
    }
  });

  it("rejects when the LiDAR control could not be opened", async () => {
    const { host } = fakeHost({ addLidarLayerFromUrl: async () => null });
    const api = createAppAPI(undefined, host);
    await assert.rejects(
      api.addPointCloudLayer("https://example.com/a.laz"),
      /could not be opened/,
    );
  });

  it("passes the LiDAR control's load errors through", async () => {
    const { host } = fakeHost({
      addLidarLayerFromUrl: async () => {
        throw new Error("Enter a valid HTTP or HTTPS LiDAR URL.");
      },
    });
    const api = createAppAPI(undefined, host);
    await assert.rejects(api.addPointCloudLayer("ftp://example.com/a.laz"), /valid HTTP/);
  });

  it("memoizes the shared maplibre-gl-lidar module", async () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const first = api.getMaplibreGlLidar();
    assert.equal(api.getMaplibreGlLidar(), first);
    // The module may not load under node (it expects a browser); only the
    // memoization is under test here.
    await first.catch(() => undefined);
  });
});

describe("plugin app API layers", () => {
  beforeEach(() => {
    useAppStore.getState().newProject({ name: "App API layers" });
  });

  it("adds a GeoJSON layer to the store and reports it through the layer queries", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const seen: string[][] = [];
    const unsubscribe = api.onLayersChanged((ids) => seen.push(ids));
    const id = api.addGeoJsonLayer("Points", { type: "FeatureCollection", features: [] });
    unsubscribe();

    const layer = useAppStore.getState().layers.find((item) => item.id === id);
    assert.equal(layer?.name, "Points");
    assert.deepEqual(api.getLayers(), [id]);
    assert.deepEqual(
      api.listLayers().map((summary) => summary.id),
      [id],
    );
    assert.deepEqual(seen, [[id]]);
  });

  it("replaces a GeoJSON layer's features in place, keeping its place and settings", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const empty = { type: "FeatureCollection" as const, features: [] };
    const first = api.addGeoJsonLayer("First", empty, "service://records/first");
    const second = api.addGeoJsonLayer("Second", empty);
    useAppStore.getState().updateLayer(first, { opacity: 0.4, visible: false });
    const point = {
      type: "Feature" as const,
      geometry: { type: "Point" as const, coordinates: [1, 2] },
      properties: { name: "kept" },
    };

    assert.equal(
      api.updateGeoJsonLayer(first, { type: "FeatureCollection", features: [point] }),
      true,
    );

    const { layers } = useAppStore.getState();
    const layer = layers.find((item) => item.id === first);
    assert.deepEqual(layer?.geojson?.features, [point]);
    assert.equal(layer?.name, "First");
    assert.equal(layer?.opacity, 0.4);
    assert.equal(layer?.visible, false);
    assert.equal(layer?.sourcePath, "service://records/first");
    assert.deepEqual(
      layers.map((item) => item.id),
      [first, second],
    );
  });

  it("refuses to replace the features of an unknown, non-GeoJSON or edited layer", () => {
    const empty = { type: "FeatureCollection" as const, features: [] };
    const point = {
      type: "Feature" as const,
      geometry: { type: "Point" as const, coordinates: [1, 2] },
      properties: {},
    };
    const api = createAppAPI(undefined, fakeHost().host);
    const tiles = api.addTileLayer("Tiles", "https://tiles.example.com/{z}/{x}/{y}.png");
    assert.equal(api.updateGeoJsonLayer("missing", empty), false);
    assert.equal(api.updateGeoJsonLayer(tiles, empty), false);

    const edited = api.addGeoJsonLayer("Edited", { type: "FeatureCollection", features: [point] });
    const editingApi = createAppAPI(
      undefined,
      fakeHost({ getGeometryEditTargetLayerId: () => edited }).host,
    );
    assert.equal(editingApi.updateGeoJsonLayer(edited, empty), false);
    const layer = useAppStore.getState().layers.find((item) => item.id === edited);
    assert.deepEqual(layer?.geojson?.features, [point], "the open session's data is left alone");
  });

  it("removes a layer and the selection on it, and ignores unknown ids", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const id = api.addGeoJsonLayer("Points", { type: "FeatureCollection", features: [] });
    assert.equal(useAppStore.getState().selectedLayerId, id);

    api.removeLayer(id);
    api.removeLayer("missing");

    assert.deepEqual(api.getLayers(), []);
    assert.notEqual(useAppStore.getState().selectedLayerId, id);
  });

  it("stores a tile layer without leaking beforeLayerId into its options", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const id = api.addTileLayer("Tiles", "https://tiles.example.com/{z}/{x}/{y}.png", {
      opacity: 0.5,
    });
    const layer = useAppStore.getState().layers.find((item) => item.id === id);
    assert.equal(layer?.type, "xyz");
    assert.equal(layer?.opacity, 0.5);
    assert.equal("beforeLayerId" in (layer ?? {}), false);
  });

  it("adds a vector tile layer from a tile template or a TileJSON URL", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const below = api.addGeoJsonLayer("Below", { type: "FeatureCollection", features: [] });
    const bounds: [number, number, number, number] = [-10, -5, 10, 5];
    const template = api.addVectorTileLayer(
      "Records",
      "https://records.example.org/mvt/node/{z}/{x}/{y}.pbf",
      {
        sourceLayers: ["node"],
        bounds,
        minzoom: 0,
        maxzoom: 14,
        opacity: 0.5,
        beforeLayerId: below,
        metadata: {
          publisher: "Records",
          sourceLayers: ["ignored"],
          // Keys that would route the layer away from the vector tile path.
          sourceKind: "maplibre-gl-vector",
          customLayerType: "custom",
          externalNativeLayer: true,
          nativeLayerIds: ["someone-elses-layer"],
          sourceIds: ["someone-elses-source"],
          sourceId: "openmaptiles",
          externalDeckLayer: true,
          controlOwnsPaint: true,
          nativeFillExtrusion: true,
        },
      },
    );
    const tileJson = api.addVectorTileLayer("Roads", "  https://tiles.example.com/roads.json\n", {
      sourceLayers: ["roads", "labels", " roads "],
      // Not a layer: kept as a map anchor, and the layer goes on top.
      beforeLayerId: "basemap-labels",
    });
    bounds[0] = 99;
    const layers = useAppStore.getState().layers;
    const templateLayer = layers.find((item) => item.id === template);
    assert.equal(templateLayer?.type, "vector-tiles");
    assert.deepEqual(templateLayer?.source, {
      type: "vector",
      tiles: ["https://records.example.org/mvt/node/{z}/{x}/{y}.pbf"],
      sourceLayer: "node",
      sourceLayers: ["node"],
      bounds: [-10, -5, 10, 5],
      minzoom: 0,
      maxzoom: 14,
    });
    assert.equal(templateLayer?.opacity, 0.5);
    assert.equal(templateLayer?.metadata.publisher, "Records");
    assert.deepEqual(templateLayer?.metadata.sourceLayers, ["node"], "GeoLibre's keys win");
    assert.equal(templateLayer?.metadata.sourceKind, "plugin-vector-tiles");
    for (const key of [
      "customLayerType",
      "externalNativeLayer",
      "nativeLayerIds",
      "sourceIds",
      "sourceId",
      "externalDeckLayer",
      "controlOwnsPaint",
      "nativeFillExtrusion",
    ]) {
      assert.equal(key in (templateLayer?.metadata ?? {}), false, `${key} is dropped`);
    }
    assert.deepEqual(
      templateLayer?.metadata.bounds,
      [-10, -5, 10, 5],
      "a copy of the plugin's array",
    );
    assert.deepEqual(
      layers.map((item) => item.id),
      [template, below, tileJson],
    );
    const tileJsonLayer = layers.find((item) => item.id === tileJson);
    assert.equal(tileJsonLayer?.source.url, "https://tiles.example.com/roads.json");
    assert.equal("tiles" in (tileJsonLayer?.source ?? {}), false);
    assert.deepEqual(tileJsonLayer?.source.sourceLayers, ["roads", "labels"]);
  });

  it("rejects a vector tile layer it could not draw", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const url = "https://tiles.example.com/{z}/{x}/{y}.pbf";
    assert.throws(
      () =>
        api.addVectorTileLayer("Tiles", "file:///tiles/{z}/{x}/{y}.pbf", { sourceLayers: ["a"] }),
      /url must be/,
    );
    assert.throws(() => api.addVectorTileLayer("Tiles", url, { sourceLayers: [] }), /sourceLayers/);
    assert.throws(
      () => api.addVectorTileLayer("Tiles", url, { sourceLayers: ["a", ""] }),
      /sourceLayers/,
    );
    assert.throws(
      () => api.addVectorTileLayer("Tiles", url, { sourceLayers: ["a"], minzoom: 10, maxzoom: 4 }),
      /minzoom/,
    );
    assert.throws(
      () =>
        api.addVectorTileLayer("Tiles", url, {
          sourceLayers: ["a"],
          bounds: [0, 0, 1] as unknown as [number, number, number, number],
        }),
      /bounds/,
    );
    assert.throws(
      () =>
        api.addVectorTileLayer("Tiles", "https://tiles.example.com/{x}/{y}.pbf", {
          sourceLayers: ["a"],
        }),
      /needs all of/,
    );
    assert.throws(
      () => api.addVectorTileLayer("Tiles", url, { sourceLayers: ["a"], maxzoom: Number.NaN }),
      /maxzoom/,
    );
    for (const opacity of [Number.NaN, -0.5, 2]) {
      assert.throws(
        () => api.addVectorTileLayer("Tiles", url, { sourceLayers: ["a"], opacity }),
        /opacity/,
      );
    }
    assert.throws(
      () =>
        api.addVectorTileLayer(
          "Tiles",
          url,
          undefined as unknown as Parameters<typeof api.addVectorTileLayer>[2],
        ),
      /sourceLayers/,
    );
    for (const bounds of [
      [0, -100, 10, 100],
      [10, 0, 0, 10],
      [0, 10, 10, 0],
      [-200, 0, 10, 10],
    ] as [number, number, number, number][]) {
      assert.throws(
        () => api.addVectorTileLayer("Tiles", url, { sourceLayers: ["a"], bounds }),
        /bounds/,
      );
    }
    assert.throws(
      () =>
        api.addVectorTileLayer("Tiles", "https://tiles.example.com/tiles.json", {
          sourceLayers: ["a"],
          minzoom: 2,
        }),
      /TileJSON URL sets its own zoom range/,
    );
    assert.throws(
      () =>
        api.addVectorTileLayer("Tiles", 42 as unknown as string, {
          sourceLayers: ["a"],
        }),
      /url must be/,
    );
    for (const name of ["", "   ", 7 as unknown as string]) {
      assert.throws(
        () => api.addVectorTileLayer(name, url, { sourceLayers: ["a"] }),
        /name must be/,
      );
    }
    assert.deepEqual(api.getLayers(), []);
  });

  it("sends a tile layer's request headers for the session only", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const template = "https://records.example.org/mvt/node/{z}/{x}/{y}.pbf";
    const tile = "https://records.example.org/mvt/node/3/2/1.pbf";
    const vector = api.addVectorTileLayer("Records", template, {
      sourceLayers: ["node"],
      headers: { Authorization: "Bearer first" },
    });
    assert.deepEqual(tileRequestHeadersFor(tile), { Authorization: "Bearer first" });
    assert.equal(
      JSON.stringify(useAppStore.getState().layers).includes("Bearer"),
      false,
      "headers never reach the store or a saved project",
    );

    assert.equal(api.setLayerRequestHeaders(vector, { Authorization: "Bearer second" }), true);
    assert.deepEqual(tileRequestHeadersFor(tile), { Authorization: "Bearer second" });
    assert.equal(api.setLayerRequestHeaders(vector, null), true);
    assert.equal(tileRequestHeadersFor(tile), undefined);

    const raster = api.addTileLayer("Raster", "https://tiles.example.com/{z}/{x}/{y}.png");
    assert.equal(api.setLayerRequestHeaders(raster, { "X-Api-Key": "k" }), true);
    assert.deepEqual(tileRequestHeadersFor("https://tiles.example.com/1/1/1.png"), {
      "X-Api-Key": "k",
    });
    api.removeLayer(raster);
    assert.equal(tileRequestHeadersFor("https://tiles.example.com/1/1/1.png"), undefined);

    const points = api.addGeoJsonLayer("Points", { type: "FeatureCollection", features: [] });
    assert.equal(api.setLayerRequestHeaders(points, { Authorization: "Bearer x" }), false);
    assert.equal(api.setLayerRequestHeaders("missing", { Authorization: "Bearer x" }), false);
    assert.throws(
      () => api.setLayerRequestHeaders(vector, { Authorization: "Bearer x\r\nX-Injected: 1" }),
      /header "Authorization"/,
    );

    api.setLayerRequestHeaders(vector, { Authorization: "Bearer third" });
    useAppStore.getState().newProject({ name: "Next" });
    assert.equal(tileRequestHeadersFor(tile), undefined, "another project starts without them");
  });

  it("drops a layer's headers however the layer is removed", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const tile = "https://records.example.org/mvt/node/3/2/1.pbf";
    const vector = api.addVectorTileLayer(
      "Records",
      "https://records.example.org/mvt/node/{z}/{x}/{y}.pbf",
      { sourceLayers: ["node"], headers: { Authorization: "Bearer token" } },
    );
    assert.ok(tileRequestHeadersFor(tile));

    // As the Layers panel does: straight through the store, not the plugin API.
    useAppStore.getState().removeLayer(vector);

    assert.equal(tileRequestHeadersFor(tile), undefined);
  });

  it("sends a URL prefix's request headers until the plugin clears them", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const prefix = "https://tiles.example.org/preview/";
    const tile = "https://tiles.example.org/preview/3/2/1.png";

    api.setUrlRequestHeaders(prefix, { Authorization: "Bearer first" });
    assert.deepEqual(tileRequestHeadersFor(tile), { Authorization: "Bearer first" });
    assert.equal(
      tileRequestHeadersFor("https://tiles.example.org/other/3/2/1.png"),
      undefined,
      "only URLs under the prefix carry them",
    );
    assert.deepEqual(useAppStore.getState().layers, [], "no layer is needed, and none is made");

    // A refreshed token replaces the one before.
    api.setUrlRequestHeaders(prefix, { Authorization: "Bearer second" });
    assert.deepEqual(tileRequestHeadersFor(tile), { Authorization: "Bearer second" });

    // They are the plugin's, not the project's: another project keeps them.
    useAppStore.getState().newProject({ name: "Next" });
    assert.deepEqual(tileRequestHeadersFor(tile), { Authorization: "Bearer second" });

    // A template is cut at its first placeholder, so it names the same prefix.
    api.setUrlRequestHeaders(`${prefix}{z}/{x}/{y}.png`, null);
    assert.equal(tileRequestHeadersFor(tile), undefined);
  });

  it("lets a layer's own headers win over a URL prefix's", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    api.setUrlRequestHeaders("https://tiles.example.org/", { Authorization: "Bearer broad" });
    const layer = api.addTileLayer("Raster", "https://tiles.example.org/mosaic/{z}/{x}/{y}.png");
    api.setLayerRequestHeaders(layer, { Authorization: "Bearer layer" });

    assert.deepEqual(tileRequestHeadersFor("https://tiles.example.org/mosaic/1/1/1.png"), {
      Authorization: "Bearer layer",
    });
    assert.deepEqual(tileRequestHeadersFor("https://tiles.example.org/preview/1/1/1.png"), {
      Authorization: "Bearer broad",
    });

    api.setUrlRequestHeaders("https://tiles.example.org/", null);
  });

  it("lets a layer's own headers win over the same URL prefix set before them", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const prefix = "https://tiles.example.org/mosaic/";
    api.setUrlRequestHeaders(prefix, { Authorization: "Bearer url" });
    const layer = api.addTileLayer("Raster", `${prefix}{z}/{x}/{y}.png`);
    api.setLayerRequestHeaders(layer, { Authorization: "Bearer layer" });

    assert.deepEqual(tileRequestHeadersFor(`${prefix}1/1/1.png`), {
      Authorization: "Bearer layer",
    });

    api.setUrlRequestHeaders(prefix, null);
  });

  it("refuses a URL prefix whose headers could reach other servers", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    for (const unscoped of [
      "",
      "{z}/{x}/{y}.png",
      "https://",
      "https://tiles.example.org",
      "https://{s}.example.org/",
    ]) {
      assert.throws(
        () => api.setUrlRequestHeaders(unscoped, { Authorization: "Bearer token" }),
        /could match other servers/,
      );
    }
    assert.equal(tileRequestHeadersFor("https://tiles.example.org/1/1/1.png"), undefined);
  });

  it("keeps a layer's headers through a token refresh, but not a move to another URL", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const vector = api.addVectorTileLayer(
      "Records",
      "https://records.example.org/mvt/node/{z}/{x}/{y}.pbf?token=first",
      { sourceLayers: ["node"], headers: { Authorization: "Bearer token" } },
    );
    const update = (tiles: string) => {
      const layer = useAppStore.getState().layers.find((item) => item.id === vector);
      useAppStore.getState().updateLayer(vector, { source: { ...layer!.source, tiles: [tiles] } });
    };

    // Only the query string after the placeholders changes: same prefix.
    update("https://records.example.org/mvt/node/{z}/{x}/{y}.pbf?token=second");
    assert.ok(tileRequestHeadersFor("https://records.example.org/mvt/node/3/2/1.pbf"));

    update("https://elsewhere.example.com/mvt/node/{z}/{x}/{y}.pbf");
    assert.equal(
      tileRequestHeadersFor("https://records.example.org/mvt/node/3/2/1.pbf"),
      undefined,
    );
    assert.equal(
      tileRequestHeadersFor("https://elsewhere.example.com/mvt/node/3/2/1.pbf"),
      undefined,
    );
  });

  it("refuses headers that could reach other servers or repeat a name", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    // A placeholder in the host leaves only "https://" to match on.
    assert.throws(
      () =>
        api.addVectorTileLayer("Shards", "https://{z}.tiles.example.com/{x}/{y}.pbf", {
          sourceLayers: ["a"],
          headers: { Authorization: "Bearer token" },
        }),
      /fixed host and path/,
    );
    assert.deepEqual(api.getLayers(), [], "no layer is added");
    const sharded = api.addTileLayer("Shards", "https://{z}.tiles.example.com/{x}/{y}.png");
    assert.throws(
      () => api.setLayerRequestHeaders(sharded, { Authorization: "Bearer token" }),
      /fixed host and path/,
    );
    assert.equal(tileRequestHeadersFor("https://basemap.example.com/1/1/1.png"), undefined);
    assert.equal(api.setLayerRequestHeaders(sharded, null), true, "clearing still works");

    const vector = api.addVectorTileLayer("Records", "https://tiles.example.com/{z}/{x}/{y}.pbf", {
      sourceLayers: ["a"],
    });
    assert.throws(
      () =>
        api.setLayerRequestHeaders(vector, {
          Authorization: "Bearer a",
          authorization: "Bearer b",
        }),
      /given more than once/,
    );
    for (const browserOwned of ["Cookie", "host", "Sec-Fetch-Mode", "Proxy-Authorization"]) {
      assert.throws(
        () => api.setLayerRequestHeaders(vector, { [browserOwned]: "x" }),
        /the browser sets header/,
        browserOwned,
      );
    }
    assert.throws(
      () => api.setLayerRequestHeaders(vector, { Authorization: "Bearer ✓" }),
      /above U\+00FF/,
    );
    assert.equal(
      api.setLayerRequestHeaders(vector, { "X-Api-Key": "café" }),
      true,
      "Latin-1 is fine",
    );
  });

  it("keeps queryable: false on a WMS layer and leaves it out otherwise (#2887)", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const options = { url: "https://example.com/wms", layers: "buildings" };
    const off = api.addWmsLayer("Off", { ...options, queryable: false });
    const on = api.addWmsLayer("On", { ...options, queryable: true });
    const unset = api.addWmsLayer("Unset", options);
    const source = (id: string) =>
      useAppStore.getState().layers.find((item) => item.id === id)?.source ?? {};
    assert.equal(source(off).queryable, false);
    assert.equal("queryable" in source(on), false);
    assert.equal("queryable" in source(unset), false);
  });

  it("rejects a WMS layer without an endpoint or layer names", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    assert.throws(() => api.addWmsLayer("WMS", { url: "", layers: "a" }), /options\.url/);
    assert.throws(
      () => api.addWmsLayer("WMS", { url: "https://example.com/wms", layers: "" }),
      /options\.layers/,
    );
    assert.equal(useAppStore.getState().layers.length, 0);
  });

  it("registers, re-registers and removes an external native layer", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    api.registerExternalNativeLayer({
      id: "ext-1",
      name: "External",
      nativeLayerIds: ["ext-1-fill"],
    });
    assert.equal(useAppStore.getState().layers.filter((l) => l.id === "ext-1").length, 1);
    // A second registration of the same id updates in place.
    api.registerExternalNativeLayer({
      id: "ext-1",
      name: "Renamed",
      nativeLayerIds: ["ext-1-fill"],
    });
    const layers = useAppStore.getState().layers.filter((l) => l.id === "ext-1");
    assert.equal(layers.length, 1);
    assert.equal(layers[0]?.name, "Renamed");

    api.unregisterExternalNativeLayer("ext-1");
    assert.equal(
      useAppStore.getState().layers.some((l) => l.id === "ext-1"),
      false,
    );
    // Unregistering an unknown id is a no-op rather than a throw.
    api.unregisterExternalNativeLayer("ext-1");
  });

  it("clears a native layer's paint bridge when removeLayer removes it", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    api.registerExternalNativeLayer({
      id: "ext-painted",
      name: "Painted",
      nativeLayerIds: ["ext-painted-custom"],
      paintBridge: { setOpacity: () => undefined },
    });
    assert.ok(getExternalNativePaintBridge("ext-painted"));

    api.removeLayer("ext-painted");

    assert.equal(getExternalNativePaintBridge("ext-painted"), undefined);
  });

  it("holds native registrations before paint-bridge writes and rebases a recovered re-registration", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const bridge = { setOpacity: () => undefined };
    const oldPath =
      "/private/var/mobile/Containers/Data/Application/old/Library/Application Support/org.geolibre.app/picked-documents/3cb9b477-d563-4d3e-8503-263ec23c01c5/data/roads.geojson";
    const root =
      "/private/var/mobile/Containers/Data/Application/current/Library/Application Support/org.geolibre.app/picked-documents";
    api.registerExternalNativeLayer({
      id: "ext-held",
      name: "Keep",
      nativeLayerIds: [],
      paintBridge: bridge,
    });
    const before = useAppStore.getState().layers;
    useAppStore.getState().setNativeDocumentCopyError("Imported-file access is unavailable.");
    try {
      for (const id of ["ext-held", "ext-new"]) {
        assert.throws(
          () =>
            api.registerExternalNativeLayer({
              id,
              name: "Retained",
              nativeLayerIds: [],
              sourcePath: oldPath,
              paintBridge: { setOpacity: () => undefined },
            }),
          /Imported-file access/,
        );
      }
      assert.equal(useAppStore.getState().layers === before, true);
      assert.equal(getExternalNativePaintBridge("ext-held") === bridge, true);
      assert.equal(getExternalNativePaintBridge("ext-new"), undefined);
      useAppStore.getState().setNativeDocumentCopyRoot(root);
      api.registerExternalNativeLayer({
        id: "ext-held",
        name: "Retained",
        nativeLayerIds: [],
        sourcePath: oldPath,
      });
      assert.equal(
        useAppStore.getState().layers.find((layer) => layer.id === "ext-held")?.sourcePath,
        oldPath.replace("/Application/old/", "/Application/current/"),
      );
    } finally {
      useAppStore.getState().setNativeDocumentCopyRoot(null);
      api.unregisterExternalNativeLayer("ext-held");
    }
  });

  it("routes the basemap to the Mapbox style while Mapbox is the primary renderer", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const changes: string[] = [];
    const unsubscribe = api.onBasemapChange((url) => changes.push(url));

    api.setBasemap("https://example.com/maplibre.json");
    assert.equal(useAppStore.getState().basemapStyleUrl, "https://example.com/maplibre.json");
    assert.equal(api.getActiveBasemap(), "https://example.com/maplibre.json");

    // Switching renderer is itself a basemap change for subscribers.
    useAppStore.setState({ primaryRenderer: "mapbox" });
    const mapboxDefault = api.getActiveBasemap();
    api.setBasemap("mapbox://styles/example/style");
    assert.equal(useAppStore.getState().basemapStyleUrl, "https://example.com/maplibre.json");
    assert.equal(api.getActiveBasemap(), "mapbox://styles/example/style");
    unsubscribe();
    useAppStore.setState({ primaryRenderer: "maplibre" });

    assert.deepEqual(changes, [
      "https://example.com/maplibre.json",
      mapboxDefault,
      "mapbox://styles/example/style",
    ]);
  });
});

describe("plugin app API PMTiles archives", () => {
  // A z0-4 raster archive (see tests/pmtiles-extract.test.ts).
  const raster = new Uint8Array(
    readFileSync(fileURLToPath(new URL("./fixtures/mini.pmtiles", import.meta.url))),
  );
  const archiveUrl = "https://tiles.example.org/archives/boundary.pmtiles";
  let requests: Array<{ url: string; headers: Headers }> = [];

  /** The raster fixture relabelled as vector tiles, its metadata listing `vectorLayers`. */
  function vectorArchive(vectorLayers?: string[]): Uint8Array {
    const metadata = gzipSync(
      JSON.stringify(vectorLayers ? { vector_layers: vectorLayers.map((id) => ({ id })) } : {}),
    );
    const bytes = new Uint8Array(raster.length + metadata.length);
    bytes.set(raster);
    bytes.set(metadata, raster.length);
    const header = new DataView(bytes.buffer);
    header.setBigUint64(24, BigInt(raster.length), true);
    header.setBigUint64(32, BigInt(metadata.length), true);
    header.setUint8(99, TileType.Mvt);
    return bytes;
  }

  /** Serve `bytes` at every URL with Range semantics, or 401 without `required` headers. */
  function serve(bytes: Uint8Array, required: Record<string, string> = {}): void {
    mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      requests.push({ url: String(input), headers });
      if (Object.entries(required).some(([name, value]) => headers.get(name) !== value)) {
        return new Response(null, { status: 401 });
      }
      const [, start, end] = /bytes=(\d+)-(\d+)/.exec(headers.get("range") ?? "") ?? [];
      const last = Math.min(Number(end), bytes.length - 1);
      return new Response(bytes.slice(Number(start), last + 1), {
        status: 206,
        headers: { "content-range": `bytes ${start}-${last}/${bytes.length}` },
      });
    });
  }

  beforeEach(() => {
    useAppStore.getState().newProject({ name: "App API PMTiles" });
    requests = [];
  });
  afterEach(() => mock.restoreAll());

  it("sends a PMTiles layer's request headers with every read of its archive", async () => {
    serve(raster, { "X-XSRF-TOKEN": "first" });
    const api = createAppAPI(undefined, fakeHost().host);
    // As Add Data → PMTiles adds it.
    const layer = createPMTilesStoreLayer({
      id: "boundary",
      name: "Boundary",
      url: archiveUrl,
      tileType: "raster",
      sourceLayers: [],
    });
    useAppStore.getState().addLayer(layer);
    assert.equal(api.setLayerRequestHeaders(layer.id, { "X-XSRF-TOKEN": "first" }), true);
    assert.equal(
      JSON.stringify(useAppStore.getState().layers).includes("first"),
      false,
      "headers never reach the store or a saved project",
    );

    // The renderers read through the shared archive, built like this.
    const archive = remotePMTilesArchive(archiveUrl);
    await archive.getHeader();
    assert.ok(requests.length > 0);
    assert.ok(requests.every(({ headers }) => headers.get("x-xsrf-token") === "first"));
    assert.equal(requests.at(-1)?.url, archiveUrl);

    // A token refresh reaches the next read without reloading the layer.
    mock.restoreAll();
    serve(raster, { "X-XSRF-TOKEN": "second" });
    assert.equal(api.setLayerRequestHeaders(layer.id, { "X-XSRF-TOKEN": "second" }), true);
    await archive.getMetadata();
    assert.equal(requests.at(-1)?.headers.get("x-xsrf-token"), "second");

    api.removeLayer(layer.id);
    assert.equal(tileRequestHeadersFor(archiveUrl), undefined);
  });

  it("reads an archive again once the headers it was missing are set", async () => {
    serve(raster, { Authorization: "Bearer token" });
    const archive = remotePMTilesArchive(archiveUrl);
    // As for a reopened project: the archive is read before the plugin sets its headers.
    await assert.rejects(archive.getHeader(), /401/);

    const api = createAppAPI(undefined, fakeHost().host);
    api.setUrlRequestHeaders("https://tiles.example.org/archives/", {
      Authorization: "Bearer token",
    });
    try {
      assert.equal((await archive.getHeader()).maxZoom, 4);
    } finally {
      api.setUrlRequestHeaders("https://tiles.example.org/archives/", null);
    }
  });

  it("reads an S3 archive again after a failed read", async () => {
    // As for a private bucket read before its credentials are entered.
    serve(raster, { Authorization: "Bearer token" });
    const archive = remotePMTilesArchive("s3://example-bucket/archives/boundary.pmtiles");
    await assert.rejects(archive.getHeader(), /403|401/);

    mock.restoreAll();
    serve(raster);
    assert.equal((await archive.getHeader()).maxZoom, 4);
  });

  it("sends no headers for an archive without a server", () => {
    const api = createAppAPI(undefined, fakeHost().host);
    const layer = createPMTilesStoreLayer({
      id: "extract",
      name: "Extract",
      url: "pmtiles://extract.pmtiles",
      tileType: "raster",
      sourceLayers: [],
    });
    useAppStore.getState().addLayer(layer);
    assert.equal(api.setLayerRequestHeaders(layer.id, { Authorization: "Bearer token" }), false);

    // The Python builder stores an archive's URL without `pmtiles://`.
    for (const url of ["/data/extract.pmtiles", "s3://example-bucket/extract.pmtiles"]) {
      const bare = { ...layer, id: url, source: { ...layer.source, url }, sourcePath: url };
      useAppStore.getState().addLayer(bare);
      assert.equal(api.setLayerRequestHeaders(bare.id, { Authorization: "Bearer token" }), false);
    }

    // An https URL in a bucket GeoLibre signs for is read through its signed URL, without them.
    registerS3UrlSigner({
      covers: (bucket) => bucket === "private",
      connections: () => [],
      presign: async () => ({ href: "https://private.s3.amazonaws.com/x", expiresAt: 0 }),
    });
    try {
      const url = "https://private.s3.amazonaws.com/extract.pmtiles";
      const signed = { ...layer, id: "signed", source: { ...layer.source, url }, sourcePath: url };
      useAppStore.getState().addLayer(signed);
      assert.equal(api.setLayerRequestHeaders(signed.id, { Authorization: "Bearer token" }), false);
    } finally {
      registerS3UrlSigner(null);
    }
  });

  it("keeps each read's own headers when the token changes mid-read", async () => {
    serve(raster);
    const api = createAppAPI(undefined, fakeHost().host);
    const prefix = "https://tiles.example.org/archives/";
    const archive = remotePMTilesArchive(archiveUrl);
    try {
      api.setUrlRequestHeaders(prefix, { "X-XSRF-TOKEN": "first" });
      const first = archive.getHeader();
      api.setUrlRequestHeaders(prefix, { "X-XSRF-TOKEN": "second" });
      const second = archive.getMetadata();
      await Promise.all([first, second]);
    } finally {
      api.setUrlRequestHeaders(prefix, null);
    }
    // The header read started before the change, so it went out with the first token.
    assert.equal(requests[0]?.headers.get("x-xsrf-token"), "first");
    assert.equal(requests.at(-1)?.headers.get("x-xsrf-token"), "second");
  });

  it("adds a vector archive as one layer drawing its source layers", async () => {
    serve(vectorArchive(["parcels", "roads"]));
    const api = createAppAPI(undefined, fakeHost().host);
    const below = api.addGeoJsonLayer("Below", { type: "FeatureCollection", features: [] });

    const all = await api.addPMTilesLayer("Boundary", archiveUrl, {
      opacity: 0.5,
      visible: false,
      beforeLayerId: below,
      metadata: {
        publisher: "Example",
        sourceKind: "plugin-vector-tiles",
        nativeLayerIds: [],
        controlArchiveId: "control-archive",
      },
    });
    const roads = await api.addPMTilesLayer("Roads", `pmtiles://${archiveUrl}`, {
      sourceLayers: ["roads"],
    });

    const layers = useAppStore.getState().layers;
    assert.deepEqual(
      layers.map((item) => item.id),
      [all, below, roads],
    );
    const layer = layers.find((item) => item.id === all);
    assert.equal(layer?.type, "pmtiles");
    assert.equal(layer?.source.url, `pmtiles://${archiveUrl}`);
    assert.equal(layer?.source.tileType, "vector");
    assert.deepEqual(layer?.source.sourceLayers, ["parcels", "roads"]);
    assert.equal(layer?.source.minzoom, 0);
    assert.equal(layer?.source.maxzoom, 4);
    assert.equal((layer?.source.bounds as number[] | undefined)?.length, 4);
    assert.deepEqual(layer?.metadata.bounds, layer?.source.bounds);
    assert.equal(layer?.opacity, 0.5);
    assert.equal(layer?.visible, false);
    assert.equal(layer?.metadata.publisher, "Example");
    assert.equal(layer?.metadata.sourceKind, "pmtiles-url", "GeoLibre's keys win");
    assert.ok((layer?.metadata.nativeLayerIds as string[]).length > 0);
    assert.equal(
      layer?.metadata.controlArchiveId,
      undefined,
      "not the PMTiles control's to remove",
    );
    const roadsLayer = layers.find((item) => item.id === roads);
    assert.deepEqual(roadsLayer?.source.sourceLayers, ["roads"]);
    assert.equal(roadsLayer?.source.url, `pmtiles://${archiveUrl}`, "one prefix, not two");
  });

  it("adds a raster archive", async () => {
    serve(raster);
    const api = createAppAPI(undefined, fakeHost().host);
    const id = await api.addPMTilesLayer("Imagery", archiveUrl);
    const layer = useAppStore.getState().layers.find((item) => item.id === id);
    assert.equal(layer?.source.tileType, "raster");
    assert.equal(layer?.source.type, "raster");
    assert.deepEqual(layer?.source.sourceLayers, []);
  });

  it("styles the layer from options.style", async () => {
    serve(vectorArchive(["parcels"]));
    const api = createAppAPI(undefined, fakeHost().host);
    const filled = await api.addPMTilesLayer("Filled", archiveUrl, {
      style: { fillColor: "#0f766e", fillOpacity: 0.2 },
    });
    const outlined = await api.addPMTilesLayer("Outlined", archiveUrl, {
      style: { fillColor: "#0f766e", strokeColor: "#111111", strokeWidth: 3 },
    });
    const styleOf = (id: string) =>
      useAppStore.getState().layers.find((item) => item.id === id)?.style;
    assert.equal(styleOf(filled)?.fillColor, "#0f766e");
    assert.equal(styleOf(filled)?.fillOpacity, 0.2);
    assert.equal(styleOf(filled)?.strokeColor, "#0f766e", "the outline follows the fill");
    assert.equal(styleOf(outlined)?.strokeColor, "#111111");
    assert.equal(styleOf(outlined)?.strokeWidth, 3);
    const cleaned = await api.addPMTilesLayer("Cleaned", archiveUrl, {
      style: { strokeWidth: "wide", fillOpacity: undefined, unknown: true } as never,
    });
    assert.equal(styleOf(cleaned)?.strokeWidth, DEFAULT_LAYER_STYLE.strokeWidth);
    assert.equal(styleOf(cleaned)?.fillOpacity, DEFAULT_LAYER_STYLE.fillOpacity);
    assert.equal(Object.hasOwn(styleOf(cleaned) ?? {}, "unknown"), false);
    const outOfRange = await api.addPMTilesLayer("Out of range", archiveUrl, {
      style: { fillOpacity: 2, circleRadius: -1 },
    });
    assert.equal(styleOf(outOfRange)?.fillOpacity, DEFAULT_LAYER_STYLE.fillOpacity);
    assert.equal(styleOf(outOfRange)?.circleRadius, DEFAULT_LAYER_STYLE.circleRadius);
    await assert.rejects(
      api.addPMTilesLayer("Bad", archiveUrl, { style: "red" as never }),
      /options.style must be an object/,
    );
  });

  it("rejects an archive it could not draw", async () => {
    const api = createAppAPI(undefined, fakeHost().host);
    serve(raster);
    await assert.rejects(api.addPMTilesLayer("Imagery", "file:///boundary.pmtiles"), /url must be/);
    await assert.rejects(api.addPMTilesLayer("Imagery", "boundary.pmtiles"), /url must be/);
    for (const name of ["", "  ", 7 as unknown as string]) {
      await assert.rejects(api.addPMTilesLayer(name, archiveUrl), /name must be/);
    }
    await assert.rejects(api.addPMTilesLayer("Imagery", archiveUrl, { opacity: 2 }), /opacity/);
    await assert.rejects(
      api.addPMTilesLayer("Imagery", archiveUrl, { visible: "false" as unknown as boolean }),
      /options.visible must be a boolean/,
    );
    await assert.rejects(
      api.addPMTilesLayer("Imagery", archiveUrl, { beforeLayerId: 42 as unknown as string }),
      /options.beforeLayerId must be a string/,
    );
    await assert.rejects(
      api.addPMTilesLayer("Imagery", archiveUrl, { sourceLayers: ["a"] }),
      /for a vector archive/,
    );
    mock.restoreAll();
    serve(vectorArchive(["parcels"]));
    await assert.rejects(
      api.addPMTilesLayer("Parcels", archiveUrl, { sourceLayers: ["parcels", ""] }),
      /sourceLayers/,
    );
    await assert.rejects(
      api.addPMTilesLayer("Parcels", archiveUrl, { sourceLayers: ["roads"] }),
      /no source layer "roads"/,
    );
    mock.restoreAll();
    serve(vectorArchive());
    await assert.rejects(api.addPMTilesLayer("Parcels", archiveUrl), /lists no source layers/);
    mock.restoreAll();
    serve(raster, { Authorization: "Bearer token" });
    await assert.rejects(
      api.addPMTilesLayer("Imagery", archiveUrl),
      /^Error: addPMTilesLayer: .*401/,
    );
    assert.deepEqual(api.getLayers(), []);
  });

  it("rejects custom headers before reading a GeoLibre-signed S3 archive", async () => {
    serve(raster);
    const url = "https://private.s3.amazonaws.com/archives/signed-boundary.pmtiles";
    const presign = mock.fn(async () => ({ href: url, expiresAt: Date.now() + 60_000 }));
    registerS3UrlSigner({
      covers: (bucket) => bucket === "private",
      connections: () => [],
      presign,
    });
    try {
      const api = createAppAPI(undefined, fakeHost().host);
      await assert.rejects(
        api.addPMTilesLayer("Imagery", url, { headers: { Authorization: "Bearer token" } }),
        /options.headers is unsupported for archives signed by GeoLibre for S3/,
      );
      assert.equal(presign.mock.callCount(), 0);
      assert.equal(requests.length, 0);
      assert.deepEqual(api.getLayers(), []);
      assert.ok(await api.addPMTilesLayer("Imagery", url, { headers: {} }));
      assert.ok(presign.mock.callCount() > 0);
    } finally {
      registerS3UrlSigner(null);
    }
  });

  it("rejects credentials embedded in an archive URL before any request", async () => {
    serve(raster);
    const api = createAppAPI(undefined, fakeHost().host);
    await assert.rejects(
      api.addPMTilesLayer("Imagery", "https://user:password@tiles.example.org/boundary.pmtiles"),
      /url must not include a username or password/,
    );
    assert.equal(requests.length, 0);
    assert.deepEqual(api.getLayers(), []);
  });

  it("registers options.headers before the archive's first read, for the session only", async () => {
    serve(vectorArchive(["parcels"]), { "X-XSRF-TOKEN": "first" });
    const api = createAppAPI(undefined, fakeHost().host);
    const id = await api.addPMTilesLayer("Boundary", archiveUrl, {
      headers: { "X-XSRF-TOKEN": "first" },
    });
    assert.ok(requests.length > 0);
    assert.ok(requests.every(({ headers }) => headers.get("x-xsrf-token") === "first"));
    assert.equal(tileRequestHeadersFor(archiveUrl)?.["X-XSRF-TOKEN"], "first");
    assert.equal(
      JSON.stringify(useAppStore.getState().layers).includes("first"),
      false,
      "headers never reach the store or a saved project",
    );
    api.removeLayer(id);
    assert.equal(tileRequestHeadersFor(archiveUrl), undefined);
  });

  it("registers headers for a URL the parser had to normalize", async () => {
    serve(raster, { Authorization: "Bearer token" });
    const api = createAppAPI(undefined, fakeHost().host);
    const id = await api.addPMTilesLayer(
      "Imagery",
      "https:tiles.example.org/archives/boundary.pmtiles",
      { headers: { Authorization: "Bearer token" } },
    );
    const layer = useAppStore.getState().layers.find((item) => item.id === id);
    assert.equal(layer?.source.url, `pmtiles://${archiveUrl}`);
    assert.equal(tileRequestHeadersFor(archiveUrl)?.Authorization, "Bearer token");
    api.removeLayer(id);
  });

  it("resolves a relative URL against the page, and keeps the absolute one", async () => {
    serve(raster, { Authorization: "Bearer token" });
    const api = createAppAPI(undefined, fakeHost().host);
    // The app served from the archive's own host, under a sub-path.
    Object.defineProperty(globalThis, "document", {
      value: { baseURI: "https://tiles.example.org/app/index.html" },
      configurable: true,
    });
    try {
      for (const badUrl of ["", "  ", "pmtiles://", 42 as unknown as string]) {
        await assert.rejects(api.addPMTilesLayer("Imagery", badUrl), /url must be/);
      }
      assert.equal(requests.length, 0);
      for (const url of ["../archives/boundary.pmtiles", "pmtiles:///archives/boundary.pmtiles"]) {
        const id = await api.addPMTilesLayer("Imagery", url, {
          headers: { Authorization: "Bearer token" },
        });
        const layer = useAppStore.getState().layers.find((item) => item.id === id);
        assert.equal(layer?.source.url, `pmtiles://${archiveUrl}`);
        assert.equal(tileRequestHeadersFor(archiveUrl)?.Authorization, "Bearer token");
        assert.ok(requests.every(({ url: requested }) => requested === archiveUrl));
        api.removeLayer(id);
      }
    } finally {
      delete (globalThis as { document?: unknown }).document;
    }
    // Without a base URL, the relative path is rejected.
    await assert.rejects(
      api.addPMTilesLayer("Imagery", "archives/boundary.pmtiles"),
      /url must be/,
    );
  });

  it("uses the newest layer headers for shared PMTiles reads", async () => {
    serve(raster);
    const api = createAppAPI(undefined, fakeHost().host);
    const first = await api.addPMTilesLayer("First", archiveUrl, {
      headers: { Authorization: "Bearer first" },
    });
    const second = await api.addPMTilesLayer("Second", archiveUrl, {
      headers: { Authorization: "Bearer second" },
    });
    await remotePMTilesArchive(archiveUrl).getHeader();
    assert.equal(requests.at(-1)?.headers.get("authorization"), "Bearer second");

    assert.ok(api.setLayerRequestHeaders(first, { Authorization: "Bearer refreshed" }));
    await remotePMTilesArchive(archiveUrl).getHeader();
    assert.equal(requests.at(-1)?.headers.get("authorization"), "Bearer refreshed");

    api.removeLayer(first);
    await remotePMTilesArchive(archiveUrl).getHeader();
    assert.equal(requests.at(-1)?.headers.get("authorization"), "Bearer second");
    api.removeLayer(second);
  });

  it("lets empty headers fall back to those registered for the URL", async () => {
    serve(raster, { Authorization: "Bearer token" });
    const api = createAppAPI(undefined, fakeHost().host);
    api.setUrlRequestHeaders("https://tiles.example.org/archives/", {
      Authorization: "Bearer token",
    });
    try {
      assert.ok(await api.addPMTilesLayer("Imagery", archiveUrl, { headers: {} }));
      assert.ok(requests.length > 0);
      assert.ok(requests.every(({ headers }) => headers.get("authorization") === "Bearer token"));
    } finally {
      api.setUrlRequestHeaders("https://tiles.example.org/archives/", null);
    }
  });

  it("selects PMTiles source layers by their exact archive names", async () => {
    serve(vectorArchive([" roads ", "roads"]));
    const api = createAppAPI(undefined, fakeHost().host);
    const padded = await api.addPMTilesLayer("Padded roads", archiveUrl, {
      sourceLayers: [" roads "],
    });
    const layer = useAppStore.getState().layers.find((item) => item.id === padded);
    assert.deepEqual(layer?.source.sourceLayers, [" roads "]);
  });

  it("draws each source layer once, and refuses two that share style layer ids", async () => {
    serve(vectorArchive(["parcels", "parcels"]));
    const api = createAppAPI(undefined, fakeHost().host);
    const id = await api.addPMTilesLayer("Parcels", archiveUrl);
    const layer = useAppStore.getState().layers.find((item) => item.id === id);
    assert.deepEqual(layer?.source.sourceLayers, ["parcels"]);

    mock.restoreAll();
    serve(vectorArchive(["a/b", "a_2Fb"]));
    await assert.rejects(api.addPMTilesLayer("Both", archiveUrl), /"a\/b" and "a_2Fb"/);
    assert.ok(await api.addPMTilesLayer("One", archiveUrl, { sourceLayers: ["a/b"] }));
  });

  it("rejects an archive read that outlived its project", async () => {
    serve(raster);
    const api = createAppAPI(undefined, fakeHost().host);
    const pending = api.addPMTilesLayer("Imagery", archiveUrl);
    useAppStore.getState().newProject({ name: "Replacement project" });
    await assert.rejects(pending, /project changed while the layer was loading/);
    assert.deepEqual(api.getLayers(), []);
  });
});

describe("plugin app API map access", () => {
  for (const [label, ref] of [
    ["no ref", undefined],
    ["an unmounted ref", engineRef()],
  ] as const) {
    it(`returns null or a safe default with ${label}`, () => {
      const { host, calls } = fakeHost();
      const api = createAppAPI(ref, host);
      assert.equal(api.getMap(), null);
      assert.equal(api.getViewBounds(), null);
      assert.equal(api.fitBounds([0, 0, 1, 1]), undefined);
      assert.deepEqual(api.getBasemapLayerIds(), []);
      assert.equal(api.getArcgisView(), null);
      assert.equal(api.getArcgisControlMap(), null);
      assert.equal(api.getMapboxMap(), null);
      assert.equal(api.getMapboxGl(), null);
      assert.equal(api.getMapboxAccessToken(), null);
      assert.equal(api.getCesiumScene(), null);
      assert.deepEqual(calls.cesiumSceneArgs, [ref?.current]);
      assert.equal(api.addMapControl({ onAdd: () => document, onRemove() {} } as never), false);
      assert.doesNotThrow(() => api.removeMapControl({} as never));
      assert.equal(api.setBuiltInMapControlVisible("navigation" as never, false), false);
      assert.equal(api.getBuiltInMapControlPosition("navigation" as never), "top-right");
      assert.equal(api.setBuiltInMapControlPosition("navigation" as never, "top-left"), false);
      assert.equal(api.setTerrainEnabled(true), false);
      assert.equal(api.isTerrainEnabled(), false);
    });
  }

  it("dereferences the engine lazily, so an API built before mount works after", () => {
    const ref = engineRef();
    const api = createAppAPI(ref, fakeHost().host);
    assert.equal(api.getMap(), null);
    const map = { id: "map" };
    ref.current = { getMap: () => map } as unknown as MapEngine;
    assert.equal(api.getMap(), map);
  });

  it("adds controls to the mounted engine, falling back to the Cesium host", () => {
    const added: unknown[] = [];
    const cesiumAdded: unknown[] = [];
    const { host } = fakeHost({
      getPrimaryCesiumControlHost: (() => ({
        addControl: (control: unknown) => {
          cesiumAdded.push(control);
          return true;
        },
        removeControl: () => undefined,
      })) as unknown as AppApiHost["getPrimaryCesiumControlHost"],
    });
    const control = { onAdd: () => null, onRemove: () => undefined } as never;

    const mounted = createAppAPI(
      engineRef({
        addControl: (c: unknown) => {
          added.push(c);
          return true;
        },
      } as unknown as Partial<MapEngine>),
      host,
    );
    assert.equal(mounted.addMapControl(control), true);
    assert.deepEqual([added.length, cesiumAdded.length], [1, 0]);

    const cesiumOnly = createAppAPI(engineRef(), host);
    assert.equal(cesiumOnly.addMapControl(control), true);
    assert.deepEqual([added.length, cesiumAdded.length], [1, 1]);
  });

  it("returns renderer-specific handles only from the matching engine kind", () => {
    const mapboxMap = { id: "mapbox" };
    const api = createAppAPI(
      engineRef({
        kind: "mapbox",
        getMapboxMap: () => mapboxMap,
      } as unknown as Partial<MapEngine>),
      fakeHost().host,
    );
    assert.equal(api.getMapboxMap(), mapboxMap);
    assert.equal(api.getArcgisView(), null);
  });
});

describe("plugin app API plugin lifecycle", () => {
  beforeEach(() => {
    useAppStore.getState().newProject({ name: "App API lifecycle" });
  });

  it("activates through the plugin manager and applies optional state", async () => {
    const applied: unknown[] = [];
    const { host, calls } = fakeHost();
    host.plugins.applyPluginState = (id, _app, state) => {
      applied.push([id, state]);
      return true;
    };
    const api = createAppAPI(undefined, host);
    assert.equal(await api.activatePlugin("alpha"), true);
    assert.equal(await api.activatePlugin("alpha", { zoom: 3 }), true);
    assert.deepEqual(calls.activate, ["alpha", "alpha"]);
    assert.deepEqual(applied, [["alpha", { zoom: 3 }]]);
  });

  it("resolves false from activatePlugin on PluginApiIncompatibleError while rethrowing other errors", async () => {
    const { host } = fakeHost();
    host.plugins.activate = (id) => {
      if (id === "incompatible") {
        throw new PluginApiIncompatibleError({
          pluginId: "incompatible",
          pluginName: "Incompatible",
          declaredApiVersion: "^2.0.0",
          hostApiVersion: PLUGIN_API_VERSION,
        });
      }
      throw new Error("unexpected boom");
    };
    const api = createAppAPI(undefined, host);
    assert.equal(await api.activatePlugin("incompatible"), false);
    await assert.rejects(() => api.activatePlugin("broken"), /unexpected boom/);
  });

  it("deactivates and persists the plugin state, and ignores inactive plugins", async () => {
    const { host, calls } = fakeHost();
    const api = createAppAPI(undefined, host);
    assert.equal(api.deactivatePlugin("alpha"), false);
    assert.deepEqual(calls.deactivate, []);

    await api.activatePlugin("alpha");
    assert.equal(api.deactivatePlugin("alpha"), true);
    assert.deepEqual(calls.deactivate, ["alpha"]);
    // The snapshot taken before deactivation is what gets compared.
    assert.deepEqual(calls.persisted, [JSON.stringify({ active: ["alpha"] })]);
  });

  it("contains a throwing deactivation and reports it instead of persisting", async () => {
    const { host, calls } = fakeHost();
    host.plugins.deactivate = () => {
      throw new Error("teardown failed");
    };
    const api = createAppAPI(undefined, host);
    await api.activatePlugin("alpha");
    assert.equal(api.deactivatePlugin("alpha"), false);
    assert.deepEqual(calls.errors, [
      { pluginId: "alpha", action: "deactivate", message: "teardown failed" },
    ]);
    assert.deepEqual(calls.persisted, []);
  });
});

describe("plugin app API through the plugin manager", () => {
  const OWNER = "contract-plugin";

  afterEach(() => {
    unregisterAssistantToolsByOwner(OWNER);
  });

  /**
   * Activates a plugin whose `activate` runs `body` with the scoped app.
   *
   * @param body - Receives the per-plugin app the manager hands the plugin.
   * @returns The manager and the host's recorded calls.
   */
  function activateWith(body: (app: GeoLibreAppAPI) => void) {
    const manager = new PluginManager();
    const { host, calls } = fakeHost({ plugins: manager });
    const plugin: GeoLibrePlugin = {
      id: OWNER,
      name: "Contract plugin",
      version: "1.0.0",
      activate: (app) => body(app),
      deactivate: () => undefined,
    };
    manager.register(plugin);
    const api = createAppAPI(undefined, host);
    assert.equal(manager.activate(OWNER, api), true);
    return { manager, api, calls };
  }

  it("routes credentials to the host store with the plugin's id as owner", () => {
    let read = "";
    let saved = false;
    const { calls } = activateWith((app) => {
      read = app.credentials?.get("api-token") ?? "";
      saved = app.credentials?.set("api-token", "abc") ?? false;
      assert.equal(app.credentials?.location(), "browser");
    });
    assert.equal(read, `secret:${OWNER}:api-token`);
    assert.equal(saved, true);
    assert.deepEqual(calls.credentials, [
      ["get", "api-token", OWNER],
      ["set", "api-token", "abc", OWNER],
    ]);
  });

  it("hands the host credential store through unchanged", () => {
    const { host } = fakeHost();
    assert.equal(createAppAPI(undefined, host).credentials, host.credentials);
  });

  it("scopes assistant tools to the owning plugin and drops them on deactivation", () => {
    const ownedNames = () =>
      listAssistantToolEntries()
        .filter((entry) => entry.ownerPluginId === OWNER)
        .map((entry) => entry.tool.name);
    let dispose: (() => void) | undefined;
    const { manager, api } = activateWith((app) => {
      dispose = app.registerAssistantTool?.(
        tool({
          name: "count",
          description: "Counts things.",
          inputSchema: z.object({}),
          callback: () => 1,
        }),
      );
      app.registerAssistantToolSpec?.({
        name: "sum",
        description: "Sums things.",
        callback: () => 2,
      });
    });
    const scoped = (name: string) => `plugin_${OWNER.length}_${OWNER}_${name}`;
    assert.deepEqual(ownedNames().sort(), [scoped("count"), scoped("sum")]);

    // The disposer the plugin got back removes just its own tool.
    dispose?.();
    assert.deepEqual(ownedNames(), [scoped("sum")]);

    manager.deactivate(OWNER, api);
    assert.deepEqual(ownedNames(), []);
  });

  it("does not hand the unscoped assistant registration to deactivate", () => {
    let seen: GeoLibreAppAPI | undefined;
    const manager = new PluginManager();
    const { host } = fakeHost({ plugins: manager });
    manager.register({
      id: OWNER,
      name: "Contract plugin",
      version: "1.0.0",
      activate: () => undefined,
      deactivate: (app) => {
        seen = app;
      },
    });
    const api = createAppAPI(undefined, host);
    manager.activate(OWNER, api);
    manager.deactivate(OWNER, api);
    assert.ok(seen);
    assert.equal(seen.registerAssistantTool, undefined);
    assert.equal(typeof api.registerAssistantTool, "function");
  });
});

describe("addZarrLayer", () => {
  it("forwards the icechunk option to the host (#3831)", async () => {
    let seen: Record<string, unknown> | undefined;
    const { host } = fakeHost({
      addZarrRasterLayer: (async (_api: unknown, options: Record<string, unknown>) => {
        seen = options;
        return "zarr-1";
      }) as unknown as AppApiHost["addZarrRasterLayer"],
    });
    const api = createAppAPI(engineRef(), host);
    const id = await api.addZarrLayer?.("Precipitation", "https://example.org/precip.icechunk/", {
      variable: "precip",
      icechunk: { branch: "dev" },
    });
    assert.equal(id, "zarr-1");
    assert.equal(seen?.url, "https://example.org/precip.icechunk/");
    assert.deepEqual(seen?.icechunk, { branch: "dev" });
  });
});

describe("plugin app API layer capabilities, popups, PMTiles attribution, and Layer Library (#4242, #4245, #4246)", () => {
  it("stores attribution on addPMTilesLayer and rejects non-string attribution (#4245)", async () => {
    const { host } = fakeHost();
    const api = createAppAPI(engineRef(), host);
    await assert.rejects(
      () =>
        api.addPMTilesLayer?.("Bad attr", "https://example.org/a.pmtiles", {
          attribution: 123 as unknown as string,
        }) ?? Promise.resolve(""),
      /attribution must be a string/i,
    );
  });

  it("sets layer capability flags without exposing view and returns false for unknown ids (#4246)", () => {
    const { host } = fakeHost();
    const api = createAppAPI(engineRef(), host);
    const id = api.addGeoJsonLayer("Protected", { type: "FeatureCollection", features: [] });
    // Seed a server saved view to verify plugins can neither set nor clobber it.
    useAppStore.getState().updateLayer(id, { capabilities: { view: "server_view_1" } });

    assert.equal(
      api.setLayerCapabilities?.(id, {
        export: false,
        create: false,
        view: "spoofed_view",
      } as Record<string, unknown>),
      true,
    );
    const updated = useAppStore.getState().layers.find((l) => l.id === id);
    assert.deepEqual(updated?.capabilities, {
      export: false,
      create: false,
      view: "server_view_1",
    });

    // Unset flags return to defaults; unknown layer returns false.
    assert.equal(api.setLayerCapabilities?.(id, {}), true);
    assert.deepEqual(useAppStore.getState().layers.find((l) => l.id === id)?.capabilities, {
      view: "server_view_1",
    });
    assert.equal(api.setLayerCapabilities?.("missing-id", { export: false }), false);
    assert.throws(
      () => api.setLayerCapabilities?.(id, { export: "no" as unknown as boolean }),
      /must be a boolean/i,
    );
    assert.throws(
      () => api.setLayerCapabilities?.(id, null as unknown as Record<string, boolean>),
      /must be an object/i,
    );
  });

  it("sets and clears layer popup config and returns false for unknown ids (#4246)", () => {
    const { host } = fakeHost();
    const api = createAppAPI(engineRef(), host);
    const id = api.addGeoJsonLayer("Parks", { type: "FeatureCollection", features: [] });
    const popup = {
      titleField: "name",
      fields: [{ field: "designation", label: "Designation" }],
    };

    assert.equal(api.setLayerPopup?.(id, popup), true);
    popup.titleField = "mutated";
    assert.equal(useAppStore.getState().layers.find((l) => l.id === id)?.popup?.titleField, "name");

    assert.equal(api.setLayerPopup?.(id, null), true);
    assert.equal(useAppStore.getState().layers.find((l) => l.id === id)?.popup, undefined);

    assert.equal(api.setLayerPopup?.("missing-id", null), false);
    assert.throws(
      () => api.setLayerPopup?.(id, "invalid" as unknown as null),
      /must be an object or null/i,
    );
    assert.throws(
      () => api.setLayerPopup?.(id, { fields: "name" } as unknown as null),
      /fields must be an array/i,
    );
  });

  it("lists deployment entries before user entries and adds layers from the library (#4242)", async () => {
    const { host } = fakeHost();
    const api = createAppAPI(engineRef(), host);
    const existingId = api.addGeoJsonLayer("Top layer", {
      type: "FeatureCollection",
      features: [],
    });

    useAppStore.getState().setDeploymentLayerLibrary(
      [
        {
          id: "deployment:protected-areas",
          name: "Protected areas",
          addedAt: "",
          layerType: "pmtiles",
          source: {
            type: "vector",
            tileType: "vector",
            url: "https://tiles.example.org/protected-areas.pmtiles",
            sourceLayers: ["protected_areas"],
            attribution: "Example Agency",
          },
          style: { ...DEFAULT_LAYER_STYLE, fillColor: "#2e7d32" },
          opacity: 0.9,
          metadata: { sourceKind: "pmtiles-url", tileType: "vector" },
          popup: { titleField: "name" },
          capabilities: { export: false },
        },
      ],
      "loaded",
    );
    useAppStore.getState().setLayerLibrary([
      {
        id: "user-cities",
        name: "Saved cities",
        addedAt: "2026-12-21T00:00:00Z",
        layerType: "geojson",
        source: { data: "https://example.org/cities.geojson" },
        style: { ...DEFAULT_LAYER_STYLE },
        opacity: 1,
        metadata: {},
      },
      {
        id: "user-local-only",
        name: "Huge local file",
        addedAt: "2026-12-21T00:00:00Z",
        layerType: "geojson",
        source: {},
        style: { ...DEFAULT_LAYER_STYLE },
        opacity: 1,
        metadata: {},
        sourcePath: "/data/huge.geojson",
        needsLocalFile: true,
      },
    ]);

    try {
      const items = (await api.listLayerLibrary?.()) ?? [];
      assert.deepEqual(
        items.map((item) => [item.id, item.origin]),
        [
          ["deployment:protected-areas", "deployment"],
          ["user-cities", "user"],
          ["user-local-only", "user"],
        ],
      );
      // Returned items are deep copies.
      items[0].name = "Mutated";
      assert.equal(useAppStore.getState().deploymentLayerLibrary[0]?.name, "Protected areas");

      const addedId = await api.addLayerFromLibrary?.("deployment:protected-areas", {
        beforeLayerId: existingId,
        headers: { Authorization: "Bearer tok-1" },
      });
      assert.ok(addedId);
      const layers = useAppStore.getState().layers;
      const addedLayer = layers.find((l) => l.id === addedId);
      assert.ok(addedLayer);
      assert.equal(addedLayer.name, "Protected areas");
      assert.deepEqual(addedLayer.capabilities, { export: false });
      assert.equal(addedLayer.popup?.titleField, "name");
      assert.equal(addedLayer.source.attribution, "Example Agency");
      assert.equal(addedLayer.metadata.externalNativeLayer, true);
      assert.ok(
        Array.isArray(addedLayer.metadata.nativeLayerIds) &&
          addedLayer.metadata.nativeLayerIds.length === 3,
      );
      // Inserted directly beneath existingId; the store lists layers bottom to top.
      assert.equal(
        layers.findIndex((l) => l.id === addedId),
        layers.findIndex((l) => l.id === existingId) - 1,
      );
      assert.deepEqual(tileRequestHeadersFor("https://tiles.example.org/protected-areas.pmtiles"), {
        Authorization: "Bearer tok-1",
      });

      // Headers that have no request to go with are refused before the add.
      const countBefore = useAppStore.getState().layers.length;
      await assert.rejects(
        () =>
          api.addLayerFromLibrary?.("user-cities", { headers: { "X-Key": "k" } }) ??
          Promise.resolve(""),
        /needs an entry with a tile or archive URL/i,
      );
      assert.equal(useAppStore.getState().layers.length, countBefore);

      await assert.rejects(
        () => api.addLayerFromLibrary?.("no-such-entry") ?? Promise.resolve(""),
        /unknown layer library entry/i,
      );
      const stale = api.addLayerFromLibrary?.("user-cities") ?? Promise.resolve("");
      useAppStore.setState((state) => ({ projectGeneration: state.projectGeneration + 1 }));
      await assert.rejects(stale, /project changed/i);
      await assert.rejects(
        () => api.addLayerFromLibrary?.("user-local-only") ?? Promise.resolve(""),
        /requires a local file/i,
      );
    } finally {
      useAppStore.getState().setDeploymentLayerLibrary([], "idle", null);
      useAppStore.getState().setLayerLibrary([]);
    }
  });

  it("adds a WFS layer, unless another project opens while its code loads", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          type: "FeatureCollection",
          features: [
            { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [11, 41] } },
          ],
        }),
      )) as typeof fetch;
    try {
      const api = createAppAPI(engineRef(), fakeHost().host);
      const options = { url: "https://8.8.8.8/wfs", typeName: "ns:roads" };
      // The project changes in the same tick, before the WFS code has loaded.
      const stale = api.addWfsLayer("Stale", options);
      useAppStore.getState().newProject({ name: "Replacement project" });
      await assert.rejects(stale, /project changed while the layer was loading/);
      assert.equal(useAppStore.getState().layers.length, 0);

      const id = await api.addWfsLayer("Roads", options);
      const [layer] = useAppStore.getState().layers;
      assert.equal(layer.id, id);
      assert.equal(layer.name, "Roads");
      assert.equal(layer.metadata.sourceKind, "wfs-getfeature");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("reads the WFS options at the call, so a plugin can reuse the object", async () => {
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requests.push(decodeURIComponent(String(input instanceof Request ? input.url : input)));
      return new Response(
        JSON.stringify({
          type: "FeatureCollection",
          features: [
            { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [11, 41] } },
          ],
        }),
      );
    }) as typeof fetch;
    try {
      const api = createAppAPI(engineRef(), fakeHost().host);
      const bbox: [number, number, number, number] = [10, 40, 12, 42];
      const metadata = { layerSet: "roads" };
      const options = { url: "https://8.8.8.8/wfs", typeName: "ns:roads", bbox, metadata };
      const roads = api.addWfsLayer("Roads", options);
      options.typeName = "ns:buildings";
      bbox[0] = 11;
      metadata.layerSet = "buildings";
      const buildings = api.addWfsLayer("Buildings", options);
      const ids = await Promise.all([roads, buildings]);

      const layers = ids.map((id) =>
        useAppStore.getState().layers.find((layer) => layer.id === id),
      );
      assert.deepEqual(
        layers.map((layer) => [layer?.name, layer?.metadata.layerSet]),
        [
          ["Roads", "roads"],
          ["Buildings", "buildings"],
        ],
      );
      assert.ok(requests.some((url) => url.includes("ns:roads") && url.includes("10,")));
      assert.ok(!requests.some((url) => url.includes("ns:roads") && url.includes("11,40")));
      assert.ok(requests.some((url) => url.includes("ns:buildings")));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

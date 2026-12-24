import { act, fireEvent, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import { renderHook } from "@testing-library/react";
import {
  createEmptyProject,
  DEFAULT_LAYER_STYLE,
  serializeProject,
  type GeoLibreLayer,
  type GeoLibreProject,
} from "@geolibre/core";
import type { ProjectHistorySnapshot } from "../apps/geolibre-desktop/src/lib/project-history-store";
import type { ProjectRecoveryState } from "../apps/geolibre-desktop/src/lib/project-recovery";
import {
  beginProjectSession,
  readStoredProjectSessions,
} from "../apps/geolibre-desktop/src/lib/project-history-session";

const { ProjectRecoveryDialog } =
  await import("../apps/geolibre-desktop/src/components/layout/ProjectRecoveryDialog");
const { useProjectHistory } = await import("../apps/geolibre-desktop/src/hooks/useProjectHistory");

function makeLayer(id: string): GeoLibreLayer {
  return {
    id,
    name: id,
    type: "geojson",
    source: { type: "geojson" },
    visible: true,
    opacity: 1,
    style: { ...DEFAULT_LAYER_STYLE },
    metadata: {},
  };
}

function makeProject(name: string, layers: GeoLibreLayer[] = []): GeoLibreProject {
  const styles: GeoLibreProject["styles"] = {};
  for (const item of layers) styles[item.id] = item.style;
  return { ...createEmptyProject(name), layers, styles };
}

function makeSnapshot(
  id: string,
  createdAt: string,
  project: GeoLibreProject,
  over: Partial<ProjectHistorySnapshot> = {},
): ProjectHistorySnapshot {
  const content = over.content ?? serializeProject(project);
  return {
    id,
    createdAt,
    content,
    size: content.length,
    name: project.name,
    layerCount: project.layers.length,
    basemap: project.basemapStyleUrl,
    camera: project.mapView,
    projectKey: "path:/projects/flood.geolibre.json",
    ...over,
  };
}

/** Minimal in-memory IndexedDB fake sufficient for `project-history-store.ts`. */
function installFakeIndexedDb(initialSnapshots: ProjectHistorySnapshot[] = [], failOpen = false) {
  const snapshots = new Map<string, ProjectHistorySnapshot>(initialSnapshots.map((s) => [s.id, s]));
  const metadata = new Map<string, Omit<ProjectHistorySnapshot, "content">>(
    initialSnapshots.map(({ content: _content, ...meta }) => [meta.id, meta]),
  );

  const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");

  const makeRequest = <T>(result: T) => {
    const req: Record<string, unknown> = { result, error: null };
    queueMicrotask(() => (req.onsuccess as (() => void) | undefined)?.());
    return req;
  };

  const factory = {
    open() {
      const req: Record<string, unknown> = {
        error: failOpen ? new Error("idb unavailable") : null,
      };
      const db = {
        objectStoreNames: { contains: () => true },
        close: () => {},
        transaction(_stores: string | string[], _mode: string) {
          const tx: Record<string, unknown> = { error: null };
          const scheduleComplete = () =>
            queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
          tx.objectStore = (name: string) => {
            const storeMap = name === "snapshot-metadata" ? metadata : snapshots;
            return {
              getAll: () => makeRequest([...storeMap.values()]),
              put: (value: { id: string }) => {
                storeMap.set(value.id, value as never);
                scheduleComplete();
                return makeRequest(value.id);
              },
              delete: (id: string) => {
                storeMap.delete(id);
                scheduleComplete();
                return makeRequest(undefined);
              },
              clear: () => {
                storeMap.clear();
                scheduleComplete();
                return makeRequest(undefined);
              },
            };
          };
          return tx;
        },
      };
      req.result = db;
      queueMicrotask(() => {
        if (failOpen) (req.onerror as (() => void) | undefined)?.();
        else (req.onsuccess as (() => void) | undefined)?.();
      });
      return req;
    },
  };

  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    writable: true,
    value: factory,
  });

  return {
    snapshots,
    restore: () => {
      if (original) Object.defineProperty(globalThis, "indexedDB", original);
      else Reflect.deleteProperty(globalThis, "indexedDB");
    },
  };
}

function installFakeTauri(currentLabel = "main", allWindowLabels: string[] = ["main"]) {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: currentLabel },
      currentWebview: { label: currentLabel },
      windows: allWindowLabels.map((label) => ({ label })),
    },
    invoke: async (cmd: string) => {
      if (cmd === "plugin:window|get_all_windows") {
        return allWindowLabels;
      }
      return null;
    },
  };
  return () => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  };
}

describe("ProjectRecoveryDialog", () => {
  it("shows project name, snapshot time, caveats, and handles Restore and Discard", () => {
    const snap = makeSnapshot(
      "s1",
      "2026-01-02T10:15:30.000Z",
      makeProject("Flood study", [makeLayer("rivers"), makeLayer("dams")]),
    );
    const restored: string[] = [];
    let discarded = 0;
    let dismissed = 0;

    const recovery: ProjectRecoveryState = {
      kind: "recoverable",
      snapshot: snap,
      unreadableNewerSnapshotAt: "2026-01-02T10:20:00.000Z",
      autosavePausedAfterSnapshot: true,
    };

    render(
      createElement(ProjectRecoveryDialog, {
        recovery,
        restoreError: null,
        onRestore: (s: ProjectHistorySnapshot) => {
          restored.push(s.id);
          return true;
        },
        onDiscard: () => {
          discarded += 1;
        },
        onDismiss: () => {
          dismissed += 1;
        },
      }),
    );

    assert.ok(screen.getByText("Recover unsaved work?"));
    const bodyText = document.body.textContent ?? "";
    assert.match(bodyText, /Flood study/);
    assert.match(bodyText, /2026/);
    assert.match(bodyText, /2 layers/);
    assert.match(bodyText, /will not be changed until you save/);
    // Caveat notices appear with status role.
    const statuses = screen.getAllByRole("status");
    assert.equal(statuses.length, 2);
    assert.match(statuses[0].textContent ?? "", /could not be read/);
    assert.match(statuses[1].textContent ?? "", /Autosave was paused after this snapshot/);

    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    assert.deepEqual(restored, ["s1"]);

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    assert.equal(discarded, 1);
    assert.equal(dismissed, 0);
  });

  it("falls back to recoveryDescription when the snapshot timestamp is invalid", () => {
    const snap = makeSnapshot("s-no-date", "not-a-timestamp", makeProject("Legacy map"));
    render(
      createElement(ProjectRecoveryDialog, {
        recovery: { kind: "recoverable", snapshot: snap },
        restoreError: null,
        onRestore: () => true,
        onDiscard: () => {},
        onDismiss: () => {},
      }),
    );
    assert.match(
      document.body.textContent ?? "",
      /GeoLibre did not close cleanly\. A newer autosave of “Legacy map” is available\./,
    );
    assert.doesNotMatch(document.body.textContent ?? "", /not-a-timestamp/);
  });

  it("explains why recovery is unavailable for each failure mode", () => {
    const cases: Array<{ state: ProjectRecoveryState; expected: RegExp; hasDiscard: boolean }> = [
      {
        state: {
          kind: "unavailable",
          reason: "autosave-paused",
          projectName: "Big DEM",
        },
        expected: /autosave was paused.*10 MB/i,
        hasDiscard: false,
      },
      {
        state: {
          kind: "unavailable",
          reason: "autosave-unavailable",
          projectName: "Private Map",
        },
        expected: /local history storage was unavailable/i,
        hasDiscard: false,
      },
      {
        state: {
          kind: "unavailable",
          reason: "autosave-failed",
          projectName: "Quota Map",
        },
        expected: /last autosave attempt failed/i,
        hasDiscard: false,
      },
      {
        state: {
          kind: "unavailable",
          reason: "corrupt-snapshot",
          projectName: "Damaged Map",
          snapshotCreatedAt: "2026-01-02T10:15:30.000Z",
          corruptSnapshotId: "bad-1",
        },
        expected: /could not be read.*2026|2026.*could not be read/i,
        hasDiscard: true,
      },
      {
        state: {
          kind: "unavailable",
          reason: "storage-read-failed",
          projectName: "Locked DB",
        },
        expected: /Project history storage could not be read on startup/i,
        hasDiscard: false,
      },
      {
        state: {
          kind: "unavailable",
          reason: "no-snapshot",
          projectName: "Quick Crash",
        },
        expected: /No autosave snapshot was recorded after the last save/i,
        hasDiscard: false,
      },
    ];

    for (const item of cases) {
      let dismissed = 0;
      let discarded = 0;
      const view = render(
        createElement(ProjectRecoveryDialog, {
          recovery: item.state,
          restoreError: null,
          onRestore: () => true,
          onDiscard: () => {
            discarded += 1;
          },
          onDismiss: () => {
            dismissed += 1;
          },
        }),
      );
      assert.ok(screen.getByText("Recovery unavailable"));
      assert.match(document.body.textContent ?? "", item.expected);
      assert.match(document.body.textContent ?? "", /saved project was not changed/i);
      const discardBtn = screen.queryByRole("button", { name: "Discard" });
      assert.equal(Boolean(discardBtn), item.hasDiscard);
      if (discardBtn) {
        fireEvent.click(discardBtn);
        assert.equal(discarded, 1);
      }
      const closeButtons = screen.getAllByRole("button", { name: "Close" });
      fireEvent.click(closeButtons[0]);
      assert.equal(dismissed, 1);
      view.unmount();
    }
  });
});

describe("useProjectHistory desktop crash recovery", () => {
  let restoreDb: (() => void) | null = null;
  let restoreTauri: (() => void) | null = null;
  const originalParent = Object.getOwnPropertyDescriptor(window, "parent");

  beforeEach(() => {
    // happy-dom exposes a proxy whose `window.parent !== window`, making
    // `isEmbedded()` think the test runs inside an iframe. Pin top-level
    // framing here so `?embed=1` tests embed mode explicitly.
    Object.defineProperty(window, "parent", { configurable: true, value: window });
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState(null, "", "/");
    beginProjectSession();
    localStorage.clear();
  });

  afterEach(() => {
    restoreDb?.();
    restoreDb = null;
    restoreTauri?.();
    restoreTauri = null;
    if (originalParent) Object.defineProperty(window, "parent", originalParent);
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("offers desktop recovery after an unclean exit, restores without writing disk, and acknowledges the crash", async () => {
    const snap = makeSnapshot(
      "snap-1",
      "2026-01-02T10:05:00.000Z",
      makeProject("Flood study", [makeLayer("rivers")]),
      { projectKey: "path:/projects/flood.geolibre.json" },
    );
    const db = installFakeIndexedDb([snap]);
    restoreDb = db.restore;
    restoreTauri = installFakeTauri("main", ["main"]);

    // Simulate a previous desktop session that crashed hours ago with dirty edits.
    localStorage.setItem(
      "geolibre-project-session",
      JSON.stringify({
        "crashed-tab": {
          state: "open",
          at: "2026-01-01T18:00:00.000Z",
          runtime: "desktop",
          windowLabel: "main",
          projectKey: "path:/projects/flood.geolibre.json",
          projectName: "Flood study",
          projectPath: "/projects/flood.geolibre.json",
          isDirty: true,
          dirtySince: "2026-01-02T10:00:00.000Z",
          lastSnapshotId: "snap-1",
          lastExplicitSaveAt: "2026-01-02T09:00:00.000Z",
        },
      }),
    );

    const mapRef = { current: null };
    const { result, unmount } = renderHook(() => useProjectHistory(mapRef));

    await waitFor(() => assert.equal(result.current.recovery?.kind, "recoverable"));
    assert.equal(result.current.recoverySnapshot?.id, "snap-1");
    // Dead crashed entry remains in storage until the user actually responds,
    // so another crash before they answer still offers recovery on next launch.
    assert.equal("crashed-tab" in readStoredProjectSessions(), true);

    // Restoring loads the recovered state into the store with its projectPath
    // and isDirty: true, and only then acknowledges the crashed session.
    act(() => {
      const ok = result.current.restoreRecovery(snap);
      assert.equal(ok, true);
    });
    assert.equal(result.current.recovery, null);
    assert.equal("crashed-tab" in readStoredProjectSessions(), false);
    assert.equal(useAppStore.getState().projectName, "Flood study");
    assert.equal(useAppStore.getState().projectPath, "/projects/flood.geolibre.json");
    assert.equal(useAppStore.getState().layers.length, 1);
    assert.equal(useAppStore.getState().isDirty, true);
    unmount();
  });

  it("confirms before replacing a dirty workspace on restoreRecovery and keeps state if declined", async () => {
    const snap = makeSnapshot(
      "snap-other",
      "2026-01-02T10:05:00.000Z",
      makeProject("Recovered study", [makeLayer("rivers")]),
      { projectKey: "path:/projects/recovered.geolibre.json" },
    );
    const db = installFakeIndexedDb([snap]);
    restoreDb = db.restore;
    restoreTauri = installFakeTauri("main", ["main"]);

    useAppStore.setState({
      projectName: "Unsaved workspace",
      projectPath: "/projects/current.geolibre.json",
      isDirty: true,
    });
    localStorage.setItem(
      "geolibre-project-session",
      JSON.stringify({
        "crashed-tab": {
          state: "open",
          at: "2026-01-02T10:06:00.000Z",
          runtime: "desktop",
          windowLabel: "main",
          projectKey: "path:/projects/recovered.geolibre.json",
          projectName: "Recovered study",
          projectPath: "/projects/recovered.geolibre.json",
          isDirty: true,
          dirtySince: "2026-01-02T10:00:00.000Z",
        },
      }),
    );

    const asked: string[] = [];
    let allow = false;
    const originalConfirm = window.confirm;
    window.confirm = (message?: string) => {
      asked.push(String(message));
      return allow;
    };

    try {
      const mapRef = { current: null };
      const { result, unmount } = renderHook(() => useProjectHistory(mapRef));
      await waitFor(() => assert.equal(result.current.recovery?.kind, "recoverable"));

      // Declining leaves the recovery prompt open, session unacknowledged, and workspace untouched.
      act(() => {
        assert.equal(result.current.restoreRecovery(snap), false);
      });
      assert.equal(asked.length, 1);
      assert.match(asked[0], /Unsaved workspace/);
      assert.equal(result.current.recovery?.kind, "recoverable");
      assert.equal("crashed-tab" in readStoredProjectSessions(), true);
      assert.equal(useAppStore.getState().projectName, "Unsaved workspace");

      // Confirming replaces the workspace and acknowledges the crashed session.
      allow = true;
      act(() => {
        assert.equal(result.current.restoreRecovery(snap), true);
      });
      assert.equal(asked.length, 2);
      assert.equal(result.current.recovery, null);
      assert.equal("crashed-tab" in readStoredProjectSessions(), false);
      assert.equal(useAppStore.getState().projectName, "Recovered study");
      assert.equal(useAppStore.getState().projectPath, "/projects/recovered.geolibre.json");
      unmount();
    } finally {
      window.confirm = originalConfirm;
    }
  });

  it("deletes the recovery snapshot on Discard while leaving the current workspace untouched", async () => {
    const snap = makeSnapshot(
      "snap-discard",
      "2026-01-02T10:05:00.000Z",
      makeProject("Discarded study", [makeLayer("roads")]),
      { projectKey: "path:/projects/discard.geolibre.json" },
    );
    const db = installFakeIndexedDb([snap]);
    restoreDb = db.restore;
    restoreTauri = installFakeTauri("main", ["main"]);

    localStorage.setItem(
      "geolibre-project-session",
      JSON.stringify({
        "crashed-tab": {
          state: "open",
          at: "2026-01-02T10:06:00.000Z",
          runtime: "desktop",
          windowLabel: "main",
          projectKey: "path:/projects/discard.geolibre.json",
          projectName: "Discarded study",
          projectPath: "/projects/discard.geolibre.json",
          isDirty: true,
          dirtySince: "2026-01-02T10:00:00.000Z",
        },
      }),
    );

    const mapRef = { current: null };
    const { result, unmount } = renderHook(() => useProjectHistory(mapRef));
    await waitFor(() => assert.equal(result.current.recovery?.kind, "recoverable"));
    assert.equal("crashed-tab" in readStoredProjectSessions(), true);

    // A restore that is still reading its rasters must not land after Discard.
    const pending = result.current.restoreRecovery({
      ...snap,
      rasterLayers: { roads: { id: "raster", size: 8 } },
    });
    act(() => result.current.discardRecovery());
    assert.equal(result.current.recovery, null);
    assert.equal("crashed-tab" in readStoredProjectSessions(), false);
    assert.equal(await pending, false);
    await waitFor(() => assert.equal(db.snapshots.has("snap-discard"), false));
    assert.equal(useAppStore.getState().layers.length, 0);
    unmount();
  });

  it("explains when desktop recovery is unavailable because autosave was paused", async () => {
    const db = installFakeIndexedDb([]);
    restoreDb = db.restore;
    restoreTauri = installFakeTauri("main", ["main"]);

    localStorage.setItem(
      "geolibre-project-session",
      JSON.stringify({
        "crashed-paused": {
          state: "open",
          at: "2026-01-02T10:06:00.000Z",
          runtime: "desktop",
          windowLabel: "main",
          projectKey: "path:/projects/huge.geolibre.json",
          projectName: "Huge project",
          projectPath: "/projects/huge.geolibre.json",
          isDirty: true,
          dirtySince: "2026-01-02T10:00:00.000Z",
          autosavePaused: true,
        },
      }),
    );

    const mapRef = { current: null };
    const { result, unmount } = renderHook(() => useProjectHistory(mapRef));
    await waitFor(() => assert.equal(result.current.recovery?.kind, "unavailable"));
    assert.deepEqual(result.current.recovery, {
      kind: "unavailable",
      reason: "autosave-paused",
      projectName: "Huge project",
      sessionId: "crashed-paused",
    });
    unmount();
  });

  it("does not prompt in a new desktop window when the other window is still live", async () => {
    const snap = makeSnapshot(
      "snap-live",
      "2026-01-02T10:05:00.000Z",
      makeProject("Live study", [makeLayer("roads")]),
      { projectKey: "path:/projects/live.geolibre.json" },
    );
    const db = installFakeIndexedDb([snap]);
    restoreDb = db.restore;
    // This window is workspace-1, and main is currently live!
    restoreTauri = installFakeTauri("workspace-1", ["main", "workspace-1"]);

    localStorage.setItem(
      "geolibre-project-session",
      JSON.stringify({
        "main-live-tab": {
          state: "open",
          at: new Date().toISOString(),
          runtime: "desktop",
          windowLabel: "main",
          projectKey: "path:/projects/live.geolibre.json",
          projectName: "Live study",
          projectPath: "/projects/live.geolibre.json",
          isDirty: true,
          dirtySince: "2026-01-02T10:00:00.000Z",
        },
      }),
    );

    const mapRef = { current: null };
    const { result, unmount } = renderHook(() => useProjectHistory(mapRef));
    await waitFor(() => assert.ok(Object.keys(readStoredProjectSessions()).length >= 2));
    assert.equal(result.current.recovery, null);
    // The live sibling's session entry must remain intact.
    assert.ok("main-live-tab" in readStoredProjectSessions());
    unmount();
  });

  it("suppresses recovery prompts in viewer, maponly, and embed modes", async () => {
    // Seed both a crashed project's snapshot and a snapshot for the default
    // active workspace (`unsaved:Untitled Project`) so waiting on `snapshots`
    // deterministically proves the startup async effect settled.
    const crashedSnap = makeSnapshot(
      "snap-suppressed",
      "2026-01-02T10:05:00.000Z",
      makeProject("Suppressed study", [makeLayer("roads")]),
      { projectKey: "path:/projects/suppressed.geolibre.json" },
    );
    const activeWorkspaceSnap = makeSnapshot(
      "snap-active-sentinel",
      "2026-01-02T09:00:00.000Z",
      makeProject("Untitled Project"),
      { projectKey: "unsaved:Untitled Project" },
    );
    const db = installFakeIndexedDb([crashedSnap, activeWorkspaceSnap]);
    restoreDb = db.restore;
    restoreTauri = installFakeTauri("main", ["main"]);

    const seedCrash = () =>
      localStorage.setItem(
        "geolibre-project-session",
        JSON.stringify({
          "crashed-tab": {
            state: "open",
            at: "2026-01-02T10:06:00.000Z",
            runtime: "desktop",
            windowLabel: "main",
            projectKey: "path:/projects/suppressed.geolibre.json",
            projectName: "Suppressed study",
            projectPath: "/projects/suppressed.geolibre.json",
            isDirty: true,
            dirtySince: "2026-01-02T10:00:00.000Z",
          },
        }),
      );

    // Viewer mode
    seedCrash();
    const mapRef = { current: null };
    const viewerHook = renderHook(() =>
      useProjectHistory(mapRef, { suppressRecoveryPrompt: true }),
    );
    await waitFor(() => assert.equal(viewerHook.result.current.snapshots.length, 1));
    assert.equal(viewerHook.result.current.recovery, null);
    viewerHook.unmount();

    // Map-only mode
    seedCrash();
    window.history.replaceState(null, "", "/?maponly=true");
    const mapOnlyHook = renderHook(() => useProjectHistory(mapRef));
    await waitFor(() => assert.equal(mapOnlyHook.result.current.snapshots.length, 1));
    assert.equal(mapOnlyHook.result.current.recovery, null);
    mapOnlyHook.unmount();

    // Embed mode
    seedCrash();
    window.history.replaceState(null, "", "/?embed=1");
    const embedHook = renderHook(() => useProjectHistory(mapRef));
    await waitFor(() => assert.equal(embedHook.result.current.snapshots.length, 1));
    assert.equal(embedHook.result.current.recovery, null);
    embedHook.unmount();

    // Positive control: the exact same seeded crash triggers recovery in normal mode.
    seedCrash();
    window.history.replaceState(null, "", "/");
    const normalHook = renderHook(() => useProjectHistory(mapRef));
    await waitFor(() => assert.equal(normalHook.result.current.recovery?.kind, "recoverable"));
    assert.equal(normalHook.result.current.recoverySnapshot?.id, "snap-suppressed");
    normalHook.unmount();
  });

  it("keeps standalone browser crash recovery working intact", async () => {
    const snap = makeSnapshot(
      "web-snap-1",
      "2026-01-02T10:05:00.000Z",
      makeProject("Browser study", [makeLayer("rivers")]),
      { projectKey: "unsaved:Browser study" },
    );
    const db = installFakeIndexedDb([snap]);
    restoreDb = db.restore;

    localStorage.setItem(
      "geolibre-project-session",
      JSON.stringify({
        "dead-web-tab": {
          state: "open",
          at: new Date().toISOString(),
          runtime: "web",
        },
      }),
    );

    const mapRef = { current: null };
    const { result, unmount } = renderHook(() => useProjectHistory(mapRef));
    await waitFor(() => assert.equal(result.current.recovery?.kind, "recoverable"), {
      timeout: 2000,
    });
    assert.equal(result.current.recoverySnapshot?.id, "web-snap-1");
    unmount();
  });

  it("explains storage-read-failed when IndexedDB fails to open after a desktop crash", async () => {
    const db = installFakeIndexedDb([], true);
    restoreDb = db.restore;
    restoreTauri = installFakeTauri("main", ["main"]);

    localStorage.setItem(
      "geolibre-project-session",
      JSON.stringify({
        "crashed-idb": {
          state: "open",
          at: "2026-01-02T10:06:00.000Z",
          runtime: "desktop",
          windowLabel: "main",
          projectKey: "path:/projects/locked.geolibre.json",
          projectName: "Locked DB",
          projectPath: "/projects/locked.geolibre.json",
          isDirty: true,
          dirtySince: "2026-01-02T10:00:00.000Z",
        },
      }),
    );

    const mapRef = { current: null };
    const { result, unmount } = renderHook(() => useProjectHistory(mapRef));
    await waitFor(() => assert.equal(result.current.recovery?.kind, "unavailable"));
    assert.deepEqual(result.current.recovery, {
      kind: "unavailable",
      reason: "storage-read-failed",
      projectName: "Locked DB",
      sessionId: "crashed-idb",
    });
    unmount();
  });

  it("reports corrupt-snapshot on desktop crash and deletes it on Discard", async () => {
    const corrupt = makeSnapshot(
      "snap-corrupt",
      "2026-01-02T10:05:00.000Z",
      makeProject("Corrupt study"),
      {
        projectKey: "path:/projects/corrupt.geolibre.json",
        content: "{not-json",
      },
    );
    const db = installFakeIndexedDb([corrupt]);
    restoreDb = db.restore;
    restoreTauri = installFakeTauri("main", ["main"]);

    localStorage.setItem(
      "geolibre-project-session",
      JSON.stringify({
        "crashed-corrupt": {
          state: "open",
          at: "2026-01-02T10:06:00.000Z",
          runtime: "desktop",
          windowLabel: "main",
          projectKey: "path:/projects/corrupt.geolibre.json",
          projectName: "Corrupt study",
          projectPath: "/projects/corrupt.geolibre.json",
          isDirty: true,
          dirtySince: "2026-01-02T10:00:00.000Z",
        },
      }),
    );

    const mapRef = { current: null };
    const { result, unmount } = renderHook(() => useProjectHistory(mapRef));
    await waitFor(() => assert.equal(result.current.recovery?.kind, "unavailable"));
    assert.deepEqual(result.current.recovery, {
      kind: "unavailable",
      reason: "corrupt-snapshot",
      projectName: "Corrupt study",
      snapshotCreatedAt: "2026-01-02T10:05:00.000Z",
      corruptSnapshotId: "snap-corrupt",
      sessionId: "crashed-corrupt",
    });

    act(() => result.current.discardRecovery());
    assert.equal(result.current.recovery, null);
    await waitFor(() => assert.equal(db.snapshots.has("snap-corrupt"), false));
    unmount();
  });

  it("tracks dirty desktop edits in the persisted session record and clears on save", async () => {
    const db = installFakeIndexedDb([]);
    restoreDb = db.restore;
    restoreTauri = installFakeTauri("main", ["main"]);

    const mapRef = { current: null };
    const { unmount } = renderHook(() => useProjectHistory(mapRef));
    await waitFor(() => assert.equal(Object.keys(readStoredProjectSessions()).length, 1));

    act(() => {
      useAppStore.setState({
        projectPath: "/projects/live-edit.geolibre.json",
        projectName: "Live edit",
        isDirty: true,
      });
    });

    const dirtySession = Object.values(readStoredProjectSessions())[0];
    assert.equal(dirtySession.runtime, "desktop");
    assert.equal(dirtySession.projectKey, "path:/projects/live-edit.geolibre.json");
    assert.equal(dirtySession.isDirty, true);
    assert.ok(dirtySession.dirtySince);

    act(() => {
      useAppStore.setState({ isDirty: false });
    });
    const cleanSession = Object.values(readStoredProjectSessions())[0];
    assert.equal(cleanSession.isDirty, false);
    assert.equal(cleanSession.dirtySince, null);
    unmount();
  });

  it("acknowledges only the shown crashed session and keeps other crashed projects recoverable", async () => {
    const snapA = makeSnapshot(
      "snap-a",
      "2026-01-02T10:02:00.000Z",
      makeProject("Project A", [makeLayer("rivers")]),
      { projectKey: "path:/projects/a.geolibre.json" },
    );
    const snapB = makeSnapshot(
      "snap-b",
      "2026-01-02T10:05:00.000Z",
      makeProject("Project B", [makeLayer("roads")]),
      { projectKey: "path:/projects/b.geolibre.json" },
    );
    const db = installFakeIndexedDb([snapB, snapA]);
    restoreDb = db.restore;
    restoreTauri = installFakeTauri("main", ["main"]);

    const seedBoth = () =>
      localStorage.setItem(
        "geolibre-project-session",
        JSON.stringify({
          "crashed-a": {
            state: "open",
            at: "2026-01-02T10:06:00.000Z",
            runtime: "desktop",
            windowLabel: "main",
            projectKey: "path:/projects/a.geolibre.json",
            projectName: "Project A",
            projectPath: "/projects/a.geolibre.json",
            isDirty: true,
            dirtySince: "2026-01-02T10:00:00.000Z",
          },
          "crashed-b": {
            state: "open",
            at: "2026-01-02T10:05:30.000Z",
            runtime: "desktop",
            windowLabel: "workspace-1",
            projectKey: "path:/projects/b.geolibre.json",
            projectName: "Project B",
            projectPath: "/projects/b.geolibre.json",
            isDirty: true,
            dirtySince: "2026-01-02T10:00:00.000Z",
          },
        }),
      );

    // Case 1: Discard B -> acknowledges only B and immediately offers A.
    seedBoth();
    const mapRef = { current: null };
    const first = renderHook(() => useProjectHistory(mapRef));
    await waitFor(() => assert.equal(first.result.current.recoverySnapshot?.id, "snap-b"));
    assert.equal("crashed-a" in readStoredProjectSessions(), true);
    assert.equal("crashed-b" in readStoredProjectSessions(), true);

    act(() => first.result.current.discardRecovery());
    assert.equal("crashed-b" in readStoredProjectSessions(), false);
    assert.equal("crashed-a" in readStoredProjectSessions(), true);
    assert.equal(first.result.current.recoverySnapshot?.id, "snap-a");
    await waitFor(() => assert.equal(db.snapshots.has("snap-b"), false));

    act(() => first.result.current.dismissRecovery());
    assert.equal("crashed-a" in readStoredProjectSessions(), false);
    assert.equal(first.result.current.recovery, null);
    first.unmount();

    // Case 2: Restore B -> acknowledges only B and leaves A pending for next launch.
    db.snapshots.set(snapB.id, snapB);
    localStorage.clear();
    sessionStorage.clear();
    seedBoth();
    const second = renderHook(() => useProjectHistory(mapRef));
    await waitFor(() => assert.equal(second.result.current.recoverySnapshot?.id, "snap-b"));
    act(() => {
      assert.equal(second.result.current.restoreRecovery(snapB), true);
    });
    assert.equal(second.result.current.recovery, null);
    assert.equal("crashed-b" in readStoredProjectSessions(), false);
    assert.equal("crashed-a" in readStoredProjectSessions(), true);
    second.unmount();
  });

  it("keeps restored secondary-window work recoverable if the app crashes again before saving", async () => {
    const secondarySnap = makeSnapshot(
      "snap-ws1",
      "2026-01-02T10:04:00.000Z",
      makeProject("Field draft", [makeLayer("plots")]),
      { projectKey: "unsaved:workspace-1:Field draft" },
    );
    const db = installFakeIndexedDb([secondarySnap]);
    restoreDb = db.restore;
    restoreTauri = installFakeTauri("main", ["main"]);

    localStorage.setItem(
      "geolibre-project-session",
      JSON.stringify({
        "crashed-ws1": {
          state: "open",
          at: "2026-01-02T10:05:00.000Z",
          runtime: "desktop",
          windowLabel: "workspace-1",
          projectKey: "unsaved:workspace-1:Field draft",
          projectName: "Field draft",
          projectPath: null,
          isDirty: true,
          dirtySince: "2026-01-02T10:00:00.000Z",
          lastSnapshotId: "snap-ws1",
        },
      }),
    );

    const mapRef = { current: null };
    const firstLaunch = renderHook(() => useProjectHistory(mapRef));
    await waitFor(() => assert.equal(firstLaunch.result.current.recoverySnapshot?.id, "snap-ws1"));

    act(() => {
      assert.equal(firstLaunch.result.current.restoreRecovery(secondarySnap), true);
    });
    // Old crashed entry is acknowledged, and the active main session now pins `snap-ws1`.
    const sessionsAfterRestore = readStoredProjectSessions();
    assert.equal("crashed-ws1" in sessionsAfterRestore, false);
    const activeEntries = Object.values(sessionsAfterRestore);
    assert.equal(activeEntries.length, 1);
    assert.equal(activeEntries[0].isDirty, true);
    assert.equal(activeEntries[0].lastSnapshotId, "snap-ws1");
    firstLaunch.unmount();

    // Simulate an immediate second crash (no clean close, fresh sessionStorage on relaunch).
    sessionStorage.clear();
    useAppStore.getState().newProject();
    const secondLaunch = renderHook(() => useProjectHistory(mapRef));
    await waitFor(() => assert.equal(secondLaunch.result.current.recovery?.kind, "recoverable"));
    assert.equal(secondLaunch.result.current.recoverySnapshot?.id, "snap-ws1");
    secondLaunch.unmount();
  });
});

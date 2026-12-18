import { act, render, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import type { WindowCloseGuard } from "../apps/geolibre-desktop/src/hooks/useWindowCloseGuard";
import {
  beginProjectSession,
  isProjectSessionClosing,
  readStoredProjectSessions,
} from "../apps/geolibre-desktop/src/lib/project-history-session";

const { useWindowCloseGuard } =
  await import("../apps/geolibre-desktop/src/hooks/useWindowCloseGuard");

type Callback = (payload: unknown) => void;

/** A stand-in for the Tauri IPC bridge: records commands, keeps callbacks. */
let ipc: {
  callbacks: Map<number, Callback>;
  commands: string[];
  closeHandlerId: number | null;
};

beforeEach(() => {
  ipc = { callbacks: new Map(), commands: [], closeHandlerId: null };
  let nextId = 1;
  // Unlistening on unmount goes through the event plugin's own global.
  (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: () => {},
  };
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    transformCallback: (callback: Callback) => {
      const id = nextId++;
      ipc.callbacks.set(id, callback);
      return id;
    },
    invoke: async (cmd: string, args: Record<string, unknown>) => {
      ipc.commands.push(cmd);
      if (cmd === "plugin:event|listen") {
        if (args.event === "tauri://close-requested") ipc.closeHandlerId = args.handler as number;
        return 1;
      }
      return null;
    },
  };
});

// Yield first so the unmount's async unlisten still finds these globals.
afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  delete (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__;
});

/** Render the hook and hand back a live view of its latest return value. */
function renderGuard(saveProject: () => Promise<boolean>): { current: WindowCloseGuard } {
  const result = {} as { current: WindowCloseGuard };
  function Probe() {
    result.current = useWindowCloseGuard(saveProject);
    return null;
  }
  render(createElement(Probe));
  return result;
}

/** Fire the native title-bar close, as Tauri emits it to the webview. */
async function requestClose(): Promise<void> {
  await waitFor(() => assert.notEqual(ipc.closeHandlerId, null));
  const handler = ipc.callbacks.get(ipc.closeHandlerId as number);
  await act(async () => {
    handler?.({ event: "tauri://close-requested", id: 1, payload: null });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const destroyed = () => ipc.commands.includes("plugin:window|destroy");

describe("useWindowCloseGuard", () => {
  it("closes a clean project without asking", async () => {
    const guard = renderGuard(async () => true);
    await requestClose();
    assert.equal(guard.current.windowClosePromptOpen, false);
    assert.ok(destroyed());
  });

  it("holds a dirty window open and asks first", async () => {
    useAppStore.setState({ isDirty: true });
    const guard = renderGuard(async () => true);
    await requestClose();
    assert.equal(guard.current.windowClosePromptOpen, true);
    assert.ok(!destroyed());
  });

  it("keeps the window on cancel", async () => {
    useAppStore.setState({ isDirty: true });
    const guard = renderGuard(async () => true);
    await requestClose();
    await act(() => guard.current.resolveWindowClosePrompt("cancel"));
    assert.equal(guard.current.windowClosePromptOpen, false);
    assert.ok(!destroyed());
  });

  it("closes without saving on discard", async () => {
    useAppStore.setState({ isDirty: true });
    let saves = 0;
    const guard = renderGuard(async () => {
      saves += 1;
      return true;
    });
    await requestClose();
    await act(() => guard.current.resolveWindowClosePrompt("discard"));
    assert.equal(saves, 0);
    assert.ok(destroyed());
  });

  it("saves, then closes", async () => {
    useAppStore.setState({ isDirty: true });
    let saves = 0;
    const guard = renderGuard(async () => {
      saves += 1;
      useAppStore.setState({ isDirty: false });
      return true;
    });
    await requestClose();
    await act(() => guard.current.resolveWindowClosePrompt("save"));
    assert.equal(saves, 1);
    assert.ok(destroyed());
  });

  it("keeps the window when the project is still dirty after saving", async () => {
    useAppStore.setState({ isDirty: true });
    // Reports success, but an edit landed during the write so nothing was marked saved.
    const guard = renderGuard(async () => true);
    await requestClose();
    await act(() => guard.current.resolveWindowClosePrompt("save"));
    assert.ok(!destroyed());
  });

  it("does not discard a project that replaced the one the prompt asked about", async () => {
    useAppStore.setState({ isDirty: true });
    const guard = renderGuard(async () => true);
    await requestClose();
    act(() => {
      useAppStore.setState((s) => ({ projectGeneration: s.projectGeneration + 1 }));
    });
    await act(() => guard.current.resolveWindowClosePrompt("discard"));
    assert.equal(guard.current.windowClosePromptOpen, false);
    assert.ok(!destroyed());
  });

  it("does not rebind an open prompt when the window is closed again", async () => {
    useAppStore.setState({ isDirty: true });
    const guard = renderGuard(async () => true);
    await requestClose();
    // A dirty project replaces the one the prompt asked about, then X again.
    act(() => {
      useAppStore.setState((s) => ({ projectGeneration: s.projectGeneration + 1 }));
    });
    await requestClose();
    await act(() => guard.current.resolveWindowClosePrompt("discard"));
    assert.ok(!destroyed());
  });

  it("keeps the window when the save is cancelled or fails, and asks on the next close", async () => {
    useAppStore.setState({ isDirty: true });
    const guard = renderGuard(async () => false);
    await requestClose();
    await act(() => guard.current.resolveWindowClosePrompt("save"));
    // Closed so a failed save's error dialog is not hidden under it.
    assert.equal(guard.current.windowClosePromptOpen, false);
    assert.ok(!destroyed());
    await requestClose();
    assert.equal(guard.current.windowClosePromptOpen, true);
  });

  it("asks about attribute drafts first and keeps the window when declined", async () => {
    const layerId = useAppStore.getState().addGeoJsonLayer("Cities", {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [0, 0] },
          properties: { name: "A" },
        },
      ],
    });
    useAppStore.getState().setAttributeTableDrafts(layerId, { "0": { name: "B" } });
    useAppStore.setState({ isDirty: false });
    const asked: string[] = [];
    const originalConfirm = window.confirm;
    let answer = false;
    window.confirm = (message?: string) => {
      asked.push(String(message));
      return answer;
    };
    try {
      const guard = renderGuard(async () => true);
      await requestClose();
      assert.equal(asked.length, 1);
      assert.match(asked[0], /Cities/);
      assert.equal(guard.current.windowClosePromptOpen, false);
      assert.ok(!destroyed());
      answer = true;
      await requestClose();
      assert.equal(asked.length, 2);
      assert.ok(destroyed());
    } finally {
      window.confirm = originalConfirm;
      useAppStore.getState().removeLayer(layerId);
    }
  });

  it("asks about drafts on a dirty project only once the close is decided", async () => {
    const layerId = useAppStore.getState().addGeoJsonLayer("Cities", {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [0, 0] },
          properties: { name: "A" },
        },
      ],
    });
    useAppStore.getState().setAttributeTableDrafts(layerId, { "0": { name: "B" } });
    useAppStore.setState({ isDirty: true });
    let asked = 0;
    let answer = false;
    const originalConfirm = window.confirm;
    window.confirm = () => {
      asked += 1;
      return answer;
    };
    try {
      const guard = renderGuard(async () => true);
      await requestClose();
      // The project prompt comes first; cancelling it keeps the drafts unasked.
      assert.equal(guard.current.windowClosePromptOpen, true);
      assert.equal(asked, 0);
      await act(() => guard.current.resolveWindowClosePrompt("cancel"));
      assert.equal(asked, 0);
      await requestClose();
      await act(() => guard.current.resolveWindowClosePrompt("discard"));
      assert.equal(asked, 1);
      assert.ok(!destroyed());
      answer = true;
      await requestClose();
      await act(() => guard.current.resolveWindowClosePrompt("discard"));
      assert.equal(asked, 2);
      assert.ok(destroyed());
    } finally {
      window.confirm = originalConfirm;
      useAppStore.getState().removeLayer(layerId);
    }
  });

  it("keeps the window when closed again after a save turned the project clean", async () => {
    const layerId = useAppStore.getState().addGeoJsonLayer("Cities", {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [0, 0] },
          properties: { name: "A" },
        },
      ],
    });
    useAppStore.getState().setAttributeTableDrafts(layerId, { "0": { name: "B" } });
    useAppStore.setState({ isDirty: true });
    let asked = 0;
    const originalConfirm = window.confirm;
    window.confirm = () => {
      asked += 1;
      return false;
    };
    try {
      const guard = renderGuard(async () => true);
      await requestClose();
      assert.equal(guard.current.windowClosePromptOpen, true);
      // An ordinary save finishes while the close prompt is up.
      useAppStore.setState({ isDirty: false });
      await requestClose();
      assert.ok(!destroyed());
      assert.equal(asked, 0);
      assert.equal(guard.current.windowClosePromptOpen, true);
    } finally {
      window.confirm = originalConfirm;
      useAppStore.getState().removeLayer(layerId);
    }
  });

  it("marks the project session cleanly closed on clean close and discard", async () => {
    localStorage.clear();
    beginProjectSession({ runtime: "desktop", windowLabel: "main", isDirty: false });
    renderGuard(async () => true);
    await requestClose();
    assert.ok(destroyed());
    const afterClean = Object.values(readStoredProjectSessions());
    assert.equal(afterClean.length, 1);
    assert.equal(afterClean[0].state, "closed");

    // Re-open and test dirty close via Discard.
    localStorage.clear();
    beginProjectSession({ runtime: "desktop", windowLabel: "main", isDirty: true });
    useAppStore.setState({ isDirty: true });
    const guard = renderGuard(async () => true);
    await requestClose();
    // Still open while waiting on user choice.
    assert.equal(Object.values(readStoredProjectSessions())[0].state, "open");
    await act(() => guard.current.resolveWindowClosePrompt("discard"));
    assert.equal(Object.values(readStoredProjectSessions())[0].state, "closed");
    beginProjectSession();
  });

  it("restores open session state if destroying the window fails on clean or dirty close", async () => {
    const internals = (
      window as unknown as Record<
        string,
        { invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown> }
      >
    ).__TAURI_INTERNALS__;
    const prevInvoke = internals.invoke;
    internals.invoke = async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "plugin:window|destroy") throw new Error("destroy failed");
      return prevInvoke(cmd, args);
    };

    // Clean close path
    localStorage.clear();
    beginProjectSession({ runtime: "desktop", windowLabel: "main", isDirty: false });
    useAppStore.setState({ isDirty: false });
    renderGuard(async () => true);
    await requestClose();
    assert.equal(isProjectSessionClosing(), false);
    assert.equal(Object.values(readStoredProjectSessions())[0].state, "open");

    // Dirty close path
    localStorage.clear();
    beginProjectSession({ runtime: "desktop", windowLabel: "main", isDirty: true });
    useAppStore.setState({ isDirty: true });
    const guard = renderGuard(async () => true);
    await requestClose();
    await act(() => guard.current.resolveWindowClosePrompt("discard"));
    assert.equal(isProjectSessionClosing(), false);
    assert.equal(Object.values(readStoredProjectSessions())[0].state, "open");
    beginProjectSession();
  });
});

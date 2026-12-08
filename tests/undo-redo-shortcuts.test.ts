import { useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { renderHook } from "@testing-library/react";
import { getHistoryCoalesceMs, setHistoryCoalesceMs } from "../packages/core/src/history";

const { useUndoRedoShortcuts } =
  await import("../apps/geolibre-desktop/src/hooks/useUndoRedoShortcuts");

const defaultCoalesceMs = getHistoryCoalesceMs();
afterEach(() => setHistoryCoalesceMs(defaultCoalesceMs));

const opacity = () => useAppStore.getState().basemapOpacity;

/** Put one entry on the store's undo stack: basemap opacity 1 to 0.5. */
function makeUndoableChange(): void {
  setHistoryCoalesceMs(0);
  useAppStore.getState().newProject({ name: "shortcuts" });
  useAppStore.getState().setBasemapOpacity(1);
  useAppStore.temporal.getState().clear();
  useAppStore.getState().setBasemapOpacity(0.5);
  assert.equal(useAppStore.temporal.getState().pastStates.length, 1);
}

function makeKeyEvent(key: string, opts: { shiftKey?: boolean } = {}): KeyboardEvent {
  return new KeyboardEvent("keydown", {
    key,
    ctrlKey: true,
    shiftKey: opts.shiftKey ?? false,
    bubbles: true,
    cancelable: true,
  });
}

/**
 * Stand in for the Geo Editor's document keydown listener (maplibre-gl-geo-editor
 * 0.12.2+): it claims the key with preventDefault only when its history acted.
 */
function withEditor(hasHistory: boolean, fn: () => void): void {
  const onKeyDown = (e: KeyboardEvent) => {
    if (hasHistory) e.preventDefault();
  };
  document.addEventListener("keydown", onKeyDown);
  try {
    fn();
  } finally {
    document.removeEventListener("keydown", onKeyDown);
  }
}

describe("useUndoRedoShortcuts", () => {
  it("runs the app undo on Ctrl+Z", () => {
    const { unmount } = renderHook(() => useUndoRedoShortcuts());
    try {
      makeUndoableChange();

      const event = makeKeyEvent("z");
      window.dispatchEvent(event);

      assert.equal(event.defaultPrevented, true);
      assert.equal(opacity(), 1);
    } finally {
      unmount();
    }
  });

  it("leaves Ctrl+Z to the Geo Editor when its undo acted (#3891)", () => {
    const { unmount } = renderHook(() => useUndoRedoShortcuts());
    try {
      makeUndoableChange();
      withEditor(true, () => {
        document.body.dispatchEvent(makeKeyEvent("z"));
      });
      assert.equal(opacity(), 0.5);
    } finally {
      unmount();
    }
  });

  it("leaves redo to the Geo Editor when its redo acted", () => {
    const { unmount } = renderHook(() => useUndoRedoShortcuts());
    try {
      makeUndoableChange();
      window.dispatchEvent(makeKeyEvent("z"));
      assert.equal(opacity(), 1);

      withEditor(true, () => {
        document.body.dispatchEvent(makeKeyEvent("y"));
        document.body.dispatchEvent(makeKeyEvent("z", { shiftKey: true }));
      });
      assert.equal(opacity(), 1);
    } finally {
      unmount();
    }
  });

  it("runs app undo and redo when the Geo Editor's history is empty", () => {
    const { unmount } = renderHook(() => useUndoRedoShortcuts());
    try {
      makeUndoableChange();
      withEditor(false, () => {
        document.body.dispatchEvent(makeKeyEvent("z"));
        assert.equal(opacity(), 1);

        document.body.dispatchEvent(makeKeyEvent("z", { shiftKey: true }));
        assert.equal(opacity(), 0.5);

        document.body.dispatchEvent(makeKeyEvent("z"));
        assert.equal(opacity(), 1);

        document.body.dispatchEvent(makeKeyEvent("y"));
        assert.equal(opacity(), 0.5);
      });
    } finally {
      unmount();
    }
  });
});

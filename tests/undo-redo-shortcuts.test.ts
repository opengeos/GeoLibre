import { useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderHook } from "@testing-library/react";
import { setHistoryCoalesceMs } from "../packages/core/src/history";

const { useUndoRedoShortcuts } =
  await import("../apps/geolibre-desktop/src/hooks/useUndoRedoShortcuts");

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

function pressCtrlZ(handled: boolean): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "z",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  // A control with its own history (the Geo Editor) handles the key first.
  if (handled) event.preventDefault();
  window.dispatchEvent(event);
  return event;
}

describe("useUndoRedoShortcuts", () => {
  it("runs the app undo on Ctrl+Z", () => {
    const { unmount } = renderHook(() => useUndoRedoShortcuts());
    makeUndoableChange();

    const event = pressCtrlZ(false);

    assert.equal(event.defaultPrevented, true);
    assert.equal(opacity(), 1);
    unmount();
  });

  it("leaves a Ctrl+Z another control already handled alone (#3891)", () => {
    const { unmount } = renderHook(() => useUndoRedoShortcuts());
    makeUndoableChange();

    pressCtrlZ(true);

    assert.equal(opacity(), 0.5);
    unmount();
  });
});

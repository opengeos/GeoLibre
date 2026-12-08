import { useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderHook } from "@testing-library/react";
import { setHistoryCoalesceMs } from "../packages/core/src/history";
import {
  noteGeoEditorHistoryChange,
  provideGeoEditorRuntime,
} from "../packages/plugins/src/geo-editor-state";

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

function makeKeyEvent(
  key: string,
  opts: { shiftKey?: boolean; handled?: boolean } = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    ctrlKey: true,
    shiftKey: opts.shiftKey ?? false,
    bubbles: true,
    cancelable: true,
  });
  if (opts.handled) event.preventDefault();
  return event;
}

/** Install a minimal Geo Editor runtime stub whose mounted flag the test controls. */
function makeRuntimeStub(mounted: boolean): Parameters<typeof provideGeoEditorRuntime>[0] {
  return {
    getGeometryEditTargetLayerId: () => null,
    getLastGeometryEditEnd: () => null,
    isGeoEditorUsingRightClick: () => false,
    subscribeGeometryEdit: () => () => {},
    startLayerGeometryEdit: async () => false,
    selectGeometryEditFeature: () => false,
    endLayerGeometryEdit: async () => {},
    isGeoEditorAvailableForImport: () => mounted,
    isGeoEditorMounted: () => mounted,
    addFeatureToGeoEditor: async () => false,
    getGeoEditorFeatureCount: () => 0,
    hasViewImportBaseline: () => false,
    loadViewFeaturesIntoEditor: async () => ({ imported: 0, dropped: 0 }),
    buildEditorSaveCollection: () => null,
  };
}

function withMockGeoEditor(
  mounted: boolean,
  onDocKeyDown: (e: KeyboardEvent) => void,
  fn: () => void,
): void {
  provideGeoEditorRuntime(makeRuntimeStub(mounted));
  document.addEventListener("keydown", onDocKeyDown);
  try {
    fn();
  } finally {
    document.removeEventListener("keydown", onDocKeyDown);
    provideGeoEditorRuntime(makeRuntimeStub(false));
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

  it("leaves a Ctrl+Z another control already handled alone (#3891)", () => {
    const { unmount } = renderHook(() => useUndoRedoShortcuts());
    try {
      makeUndoableChange();

      window.dispatchEvent(makeKeyEvent("z", { handled: true }));

      assert.equal(opacity(), 0.5);
    } finally {
      unmount();
    }
  });

  it("suppresses app undo when the Geo Editor actually undoes on Ctrl+Z", () => {
    const { unmount } = renderHook(() => useUndoRedoShortcuts());
    try {
      makeUndoableChange();
      withMockGeoEditor(
        true,
        (e) => {
          noteGeoEditorHistoryChange();
          e.preventDefault();
        },
        () => {
          document.body.dispatchEvent(makeKeyEvent("z"));
          assert.equal(opacity(), 0.5);
        },
      );
    } finally {
      unmount();
    }
  });

  it("falls through to app undo and redo when the mounted Geo Editor has empty history", () => {
    const { unmount } = renderHook(() => useUndoRedoShortcuts());
    try {
      makeUndoableChange();
      // Mirrors maplibre-gl-geo-editor's keydown handler: calls preventDefault()
      // unconditionally even when undo()/redo() returns false (no onHistoryChange).
      withMockGeoEditor(
        true,
        (e) => {
          e.preventDefault();
        },
        () => {
          document.body.dispatchEvent(makeKeyEvent("z"));
          assert.equal(opacity(), 1);

          document.body.dispatchEvent(makeKeyEvent("z", { shiftKey: true }));
          assert.equal(opacity(), 0.5);

          document.body.dispatchEvent(makeKeyEvent("z"));
          assert.equal(opacity(), 1);

          document.body.dispatchEvent(makeKeyEvent("y"));
          assert.equal(opacity(), 0.5);
        },
      );
    } finally {
      unmount();
    }
  });

  it("suppresses app redo when the Geo Editor actually redoes on Ctrl+Y", () => {
    const { unmount } = renderHook(() => useUndoRedoShortcuts());
    try {
      makeUndoableChange();
      // Undo once in the app so the app has a redo entry waiting.
      window.dispatchEvent(makeKeyEvent("z"));
      assert.equal(opacity(), 1);

      withMockGeoEditor(
        true,
        (e) => {
          noteGeoEditorHistoryChange();
          e.preventDefault();
        },
        () => {
          document.body.dispatchEvent(makeKeyEvent("y"));
          assert.equal(opacity(), 1);
        },
      );
    } finally {
      unmount();
    }
  });
});

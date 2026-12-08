import {
  canRedoProjectRestore,
  canUndoProjectRestore,
  redo,
  undo,
  useAppStore,
} from "@geolibre/core";
import {
  getGeoEditorHistoryGeneration,
  isGeoEditorMounted,
} from "@geolibre/plugins/geo-editor-state";
import { useEffect } from "react";

/** True when focus is in a text-editing surface (let the browser handle undo). */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  // SELECT is intentionally omitted: a <select> has no native text undo, so we
  // let the app's undo/redo run even when one is focused.
  return tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable;
}

/**
 * Global Ctrl/Cmd+Z (undo) and Ctrl/Cmd+Shift+Z / Ctrl+Y (redo) shortcuts for
 * layer + style history. Ignored while editing text. Mount once at the app root.
 */
export function useUndoRedoShortcuts(): void {
  useEffect(() => {
    // Snapshot the Geo Editor history generation before document-level bubble
    // listeners run. `maplibre-gl-geo-editor` calls `preventDefault()` on
    // Ctrl/Cmd+Z and redo even when its own history stack is empty, so
    // `defaultPrevented` alone would block app undo/redo whenever the editor
    // is open. When the editor actually undoes or redoes, its `onHistoryChange`
    // fires synchronously during the same keydown event and bumps the counter.
    const preDispatch = new WeakMap<KeyboardEvent, { gen: number; prevented: boolean }>();

    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      preDispatch.set(e, {
        gen: getGeoEditorHistoryGeneration(),
        prevented: e.defaultPrevented,
      });
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const before = preDispatch.get(e);
      preDispatch.delete(e);
      const geoEditorActed =
        before !== undefined && getGeoEditorHistoryGeneration() !== before.gen;
      if (geoEditorActed) return;
      // Respect preventDefault() from other controls (or pre-cancelled events).
      // When the Geo Editor is mounted and did not change its history, its
      // unconditional preventDefault() must not swallow app undo/redo.
      if (e.defaultPrevented && ((before?.prevented ?? false) || !isGeoEditorMounted())) return;
      if (isEditableTarget(e.target)) return;
      // Undo/redo author the project, so a deployment that withheld
      // `project:edit` withholds the keys too (issue #1673). This handler is
      // its own listener rather than a registry command, so the capability
      // filter on the command palette never sees it.
      if (!useAppStore.getState().deploymentCapabilities.has("project:edit")) return;
      const key = e.key.toLowerCase();
      // Ctrl/Cmd+Shift+Z, or the Windows-style Ctrl+Y (Ctrl only, not Cmd+Y).
      const isRedo = (key === "z" && e.shiftKey) || (key === "y" && e.ctrlKey && !e.shiftKey);
      const isUndo = key === "z" && !e.shiftKey;
      if (!isUndo && !isRedo) return;
      // Only consume the event when there is actually something to do, so an
      // empty stack doesn't swallow the browser/OS shortcut (e.g. Cmd+Y).
      const temporal = useAppStore.temporal.getState();
      if (isRedo && (temporal.futureStates.length > 0 || canRedoProjectRestore())) {
        e.preventDefault();
        redo();
      } else if (isUndo && (temporal.pastStates.length > 0 || canUndoProjectRestore())) {
        e.preventDefault();
        undo();
      }
    };
    window.addEventListener("keydown", onKeyDownCapture, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDownCapture, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);
}

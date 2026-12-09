import {
  canRedoProjectRestore,
  canUndoProjectRestore,
  redo,
  undo,
  useAppStore,
} from "@geolibre/core";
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
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      // A control with its own history claims the key with preventDefault.
      // The Geo Editor (maplibre-gl-geo-editor 0.12.2+) does so only when its
      // undo/redo acted, so an empty editor history leaves the key to the app.
      // Running the app undo as well would revert the store sync of the
      // editor's undo (issue #3891).
      if (e.defaultPrevented) return;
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
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}

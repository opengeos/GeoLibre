import { useEffect } from "react";
import { isTauri } from "../lib/is-tauri";
import {
  isBrowserReloadShortcut,
  shouldSuppressNativeContextMenu,
} from "../lib/webview-context-guard";

/**
 * Prevents the desktop WebView's built-in page reload paths from resetting the
 * active project and discarding unsaved work (issue #3985).
 *
 * - Suppresses the WebView's native right-click menu (which includes "Refresh"
 *   / "Reload") outside text inputs and right-clicks on selected text in both
 *   dev and packaged desktop builds so panel right-click behavior stays
 *   consistent, while letting custom app context menus run first.
 * - Blocks `F5` and `Ctrl/Cmd+R` reload shortcuts in packaged desktop builds
 *   only (keeping hot reload shortcuts available in `tauri:dev`) during the
 *   capture phase so inputs that call `stopPropagation()` (such as inline
 *   layer/group rename fields) cannot let a reload slip through.
 *
 * A no-op in the browser, where {@link useBeforeUnloadGuard} protects reloads.
 */
export function useDesktopWebviewGuard(): void {
  useEffect(() => {
    if (!isTauri()) return;

    const handleContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      if (shouldSuppressNativeContextMenu(event.target, window.getSelection())) {
        event.preventDefault();
      }
    };

    document.addEventListener("contextmenu", handleContextMenu);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (isBrowserReloadShortcut(event)) {
        event.preventDefault();
      }
    };

    const blockReloadShortcuts = !import.meta.env.DEV;
    if (blockReloadShortcuts) {
      window.addEventListener("keydown", handleKeyDown, true);
    }

    return () => {
      document.removeEventListener("contextmenu", handleContextMenu);
      if (blockReloadShortcuts) {
        window.removeEventListener("keydown", handleKeyDown, true);
      }
    };
  }, []);
}

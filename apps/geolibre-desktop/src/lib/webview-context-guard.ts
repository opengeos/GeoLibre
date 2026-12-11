/** Input types where users expect native Cut/Copy/Paste context menus. */
const EDITABLE_INPUT_TYPES = new Set([
  "",
  "text",
  "search",
  "url",
  "tel",
  "email",
  "password",
  "number",
]);

function asElement(target: EventTarget | null): Element | null {
  if (!target || typeof target !== "object") return null;
  if ("nodeType" in target) {
    const node = target as Node;
    if (node.nodeType === 1) return node as Element;
    if (node.nodeType === 3) return node.parentElement;
  }
  return null;
}

/**
 * Whether a `contextmenu` event should suppress the browser/WebView's native
 * context menu.
 *
 * Native menus in desktop WebViews (such as Edge WebView2 on Windows) expose a
 * page-level "Refresh" / "Reload" command that reloads the entire application
 * and wipes an unsaved project. Keep the native menu only where users need
 * clipboard actions: editable text fields and active text selections.
 *
 * @param target - The `event.target` of the `contextmenu` event.
 * @param selectionText - The currently selected text, if any.
 * @returns `true` when the native menu should be suppressed via `preventDefault()`.
 */
export function shouldSuppressNativeContextMenu(
  target: EventTarget | null,
  selectionText = "",
): boolean {
  if (selectionText.trim().length > 0) return false;
  const element = asElement(target);
  if (!element) return true;

  if (element instanceof HTMLElement && element.isContentEditable) return false;
  if (
    element.closest(
      'textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
    )
  ) {
    return false;
  }

  const input = element.closest("input");
  if (input) {
    const type = (input.getAttribute("type") ?? "").toLowerCase();
    if (EDITABLE_INPUT_TYPES.has(type)) return false;
  }

  return true;
}

/**
 * Whether a keyboard event is a browser page-reload shortcut (`F5`, `Ctrl+R`,
 * `Cmd+R`, and their Shift hard-reload variants).
 *
 * @param event - Keyboard event fields to inspect.
 * @returns `true` if the shortcut would reload the WebView.
 */
export function isBrowserReloadShortcut(event: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}): boolean {
  if (event.key === "F5") return true;
  return (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "r";
}

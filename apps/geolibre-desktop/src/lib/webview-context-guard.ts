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

function asNode(target: EventTarget | null): Node | null {
  if (!target || typeof target !== "object") return null;
  if ("nodeType" in target) return target as Node;
  return null;
}

function asElement(target: EventTarget | null): Element | null {
  const node = asNode(target);
  if (!node) return null;
  if (node.nodeType === 1) return node as Element;
  if (node.nodeType === 3) return node.parentElement;
  return null;
}

function hasSelectionCoveringTarget(
  target: EventTarget | null,
  selection: Selection | string | null | undefined,
): boolean {
  if (!selection) return false;
  if (typeof selection === "string") {
    return selection.trim().length > 0;
  }
  if (selection.toString().trim().length === 0) return false;
  const node = asNode(target);
  if (!node || selection.rangeCount === 0) return false;
  // Require the selection to intersect the clicked node so an unrelated
  // selection in another panel cannot re-enable the native Refresh menu here.
  if (typeof selection.containsNode === "function") {
    return selection.containsNode(node, true);
  }
  for (let i = 0; i < selection.rangeCount; i++) {
    const range = selection.getRangeAt(i);
    if (range.intersectsNode?.(node)) return true;
  }
  return false;
}

/**
 * Whether a `contextmenu` event should suppress the browser/WebView's native
 * context menu.
 *
 * Native menus in desktop WebViews (such as Edge WebView2 on Windows) expose a
 * page-level "Refresh" / "Reload" command that reloads the entire application
 * and wipes an unsaved project. Keep the native menu only where users need
 * clipboard actions: editable text fields and right-clicks on actively
 * selected text.
 *
 * @param target - The `event.target` of the `contextmenu` event.
 * @param selection - The active `Selection` (or selected text string), if any.
 * @returns `true` when the native menu should be suppressed via `preventDefault()`.
 */
export function shouldSuppressNativeContextMenu(
  target: EventTarget | null,
  selection?: Selection | string | null,
): boolean {
  if (hasSelectionCoveringTarget(target, selection)) return false;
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

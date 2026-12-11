import { act, render } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import {
  isBrowserReloadShortcut,
  shouldSuppressNativeContextMenu,
} from "../apps/geolibre-desktop/src/lib/webview-context-guard";

const { useDesktopWebviewGuard } =
  await import("../apps/geolibre-desktop/src/hooks/useDesktopWebviewGuard");

function GuardHarness() {
  useDesktopWebviewGuard();
  return createElement("div", { "data-testid": "guard-host" }, "panel");
}

function setTauriFlag(enabled: boolean): () => void {
  const win = window as unknown as Record<string, unknown>;
  const hadKey = "__TAURI_INTERNALS__" in win;
  const previous = win.__TAURI_INTERNALS__;
  if (enabled) {
    win.__TAURI_INTERNALS__ = {};
  } else {
    delete win.__TAURI_INTERNALS__;
  }
  return () => {
    if (hadKey) win.__TAURI_INTERNALS__ = previous;
    else delete win.__TAURI_INTERNALS__;
  };
}

describe("shouldSuppressNativeContextMenu", () => {
  it("suppresses native context menus on regular UI chrome", () => {
    const div = document.createElement("div");
    const span = document.createElement("span");
    span.textContent = "Layer name";
    div.appendChild(span);
    assert.equal(shouldSuppressNativeContextMenu(div), true);
    assert.equal(shouldSuppressNativeContextMenu(span.firstChild), true);
    assert.equal(shouldSuppressNativeContextMenu(null), true);
  });

  it("allows native context menus inside editable text inputs and textareas", () => {
    const textInput = document.createElement("input");
    textInput.type = "text";
    const searchInput = document.createElement("input");
    searchInput.type = "search";
    const defaultInput = document.createElement("input");
    const textarea = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const editableChild = document.createElement("span");
    editable.appendChild(editableChild);

    assert.equal(shouldSuppressNativeContextMenu(textInput), false);
    assert.equal(shouldSuppressNativeContextMenu(searchInput), false);
    assert.equal(shouldSuppressNativeContextMenu(defaultInput), false);
    assert.equal(shouldSuppressNativeContextMenu(textarea), false);
    assert.equal(shouldSuppressNativeContextMenu(editableChild), false);
  });

  it("suppresses native context menus on non-text inputs like checkboxes and range sliders", () => {
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    const range = document.createElement("input");
    range.type = "range";
    assert.equal(shouldSuppressNativeContextMenu(checkbox), true);
    assert.equal(shouldSuppressNativeContextMenu(range), true);
  });

  it("allows native context menus when the user has an active text selection", () => {
    const div = document.createElement("div");
    assert.equal(shouldSuppressNativeContextMenu(div, "selected text"), false);
    assert.equal(shouldSuppressNativeContextMenu(div, "   "), true);
  });

  it("only exempts a Selection when it intersects the right-clicked target", () => {
    const selectedEl = document.createElement("span");
    selectedEl.textContent = "Copyable text";
    const otherPanel = document.createElement("div");
    const mockSelection = {
      rangeCount: 1,
      toString: () => "Copyable text",
      containsNode: (node: Node) => node === selectedEl || selectedEl.contains(node),
    } as unknown as Selection;

    assert.equal(shouldSuppressNativeContextMenu(selectedEl, mockSelection), false);
    assert.equal(shouldSuppressNativeContextMenu(otherPanel, mockSelection), true);
  });
});

describe("isBrowserReloadShortcut", () => {
  it("detects F5 and Ctrl/Cmd+R reload shortcuts", () => {
    assert.equal(
      isBrowserReloadShortcut({ key: "F5", ctrlKey: false, metaKey: false, altKey: false }),
      true,
    );
    assert.equal(
      isBrowserReloadShortcut({ key: "r", ctrlKey: true, metaKey: false, altKey: false }),
      true,
    );
    assert.equal(
      isBrowserReloadShortcut({ key: "R", ctrlKey: false, metaKey: true, altKey: false }),
      true,
    );
  });

  it("ignores non-reload shortcuts", () => {
    assert.equal(
      isBrowserReloadShortcut({ key: "r", ctrlKey: false, metaKey: false, altKey: false }),
      false,
    );
    assert.equal(
      isBrowserReloadShortcut({ key: "r", ctrlKey: true, metaKey: false, altKey: true }),
      false,
    );
    assert.equal(
      isBrowserReloadShortcut({ key: "s", ctrlKey: true, metaKey: false, altKey: false }),
      false,
    );
  });
});

describe("useDesktopWebviewGuard", () => {
  it("suppresses native context menus and reload keys in Tauri desktop", () => {
    const restoreTauri = setTauriFlag(true);
    try {
      const rendered = render(createElement(GuardHarness));
      const host = rendered.getByTestId("guard-host");

      const ctxEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      act(() => {
        host.dispatchEvent(ctxEvent);
      });
      assert.equal(ctxEvent.defaultPrevented, true);

      const input = document.createElement("input");
      input.type = "text";
      host.appendChild(input);
      const inputCtxEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      act(() => {
        input.dispatchEvent(inputCtxEvent);
      });
      assert.equal(inputCtxEvent.defaultPrevented, false);

      const reloadEvent = new KeyboardEvent("keydown", {
        key: "F5",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        window.dispatchEvent(reloadEvent);
      });
      assert.equal(reloadEvent.defaultPrevented, true);

      const ctrlR = new KeyboardEvent("keydown", {
        key: "r",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        window.dispatchEvent(ctrlR);
      });
      assert.equal(ctrlR.defaultPrevented, true);

      // Capture-phase guard must still block reloads even when a focused input
      // calls stopPropagation() (like inline layer/group rename fields).
      input.addEventListener("keydown", (event) => event.stopPropagation());
      const inputReload = new KeyboardEvent("keydown", {
        key: "F5",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        input.dispatchEvent(inputReload);
      });
      assert.equal(inputReload.defaultPrevented, true);

      rendered.unmount();
    } finally {
      restoreTauri();
    }
  });

  it("is a no-op outside Tauri", () => {
    const restoreTauri = setTauriFlag(false);
    try {
      const rendered = render(createElement(GuardHarness));
      const host = rendered.getByTestId("guard-host");

      const ctxEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      act(() => {
        host.dispatchEvent(ctxEvent);
      });
      assert.equal(ctxEvent.defaultPrevented, false);

      const reloadEvent = new KeyboardEvent("keydown", {
        key: "F5",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        window.dispatchEvent(reloadEvent);
      });
      assert.equal(reloadEvent.defaultPrevented, false);

      rendered.unmount();
    } finally {
      restoreTauri();
    }
  });
});

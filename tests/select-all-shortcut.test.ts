import "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderHook } from "@testing-library/react";

const { useGlobalShortcuts } =
  await import("../apps/geolibre-desktop/src/hooks/useGlobalShortcuts");

/** Whether Ctrl+A pressed on `html`'s element gets cancelled. */
function cancelled(html: string, init: KeyboardEventInit = {}): boolean {
  const host = document.body.appendChild(document.createElement("div"));
  host.innerHTML = html;
  const event = new KeyboardEvent("keydown", {
    key: "a",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  host.firstElementChild!.dispatchEvent(event);
  host.remove();
  return event.defaultPrevented;
}

describe("useGlobalShortcuts select-all", () => {
  it("cancels Ctrl+A outside text entry and leaves it inside", () => {
    const { unmount } = renderHook(() => useGlobalShortcuts({ commands: [] }));
    try {
      assert.equal(cancelled("<div></div>"), true);
      assert.equal(cancelled("<div></div>", { repeat: true }), true);
      assert.equal(cancelled("<div></div>", { key: "ф", code: "KeyA" }), true);
      assert.equal(cancelled("<div></div>", { key: "q", code: "KeyA" }), false);
      assert.equal(cancelled('<input type="checkbox">'), true);
      assert.equal(cancelled("<select></select>"), true);
      assert.equal(cancelled("<select multiple></select>"), false);
      assert.equal(cancelled('<div contenteditable="false"></div>'), true);
      assert.equal(cancelled("<input>"), false);
      assert.equal(cancelled('<input type="number">'), false);
      assert.equal(cancelled("<textarea></textarea>"), false);
      assert.equal(cancelled('<div contenteditable="true"></div>'), false);
      assert.equal(cancelled("<div></div>", { shiftKey: true }), false);
    } finally {
      unmount();
    }
  });

  it("uses Cmd+A on macOS", () => {
    const platform = Object.getOwnPropertyDescriptor(navigator, "platform");
    Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
    const { unmount } = renderHook(() => useGlobalShortcuts({ commands: [] }));
    try {
      assert.equal(cancelled("<div></div>", { ctrlKey: false, metaKey: true }), true);
      assert.equal(cancelled("<div></div>"), false);
    } finally {
      unmount();
      if (platform) Object.defineProperty(navigator, "platform", platform);
      else delete (navigator as { platform?: string }).platform;
    }
  });
});

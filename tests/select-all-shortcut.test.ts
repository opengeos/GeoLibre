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
  try {
    host.firstElementChild!.dispatchEvent(event);
  } finally {
    host.remove();
  }
  return event.defaultPrevented;
}

/** Run `fn` with `navigator.platform` fixed, so the result does not depend on the host OS. */
function withPlatform(value: string, fn: () => void): void {
  const platform = Object.getOwnPropertyDescriptor(navigator, "platform");
  Object.defineProperty(navigator, "platform", { value, configurable: true });
  let unmount = () => {};
  try {
    unmount = renderHook(() => useGlobalShortcuts({ commands: [] })).unmount;
    fn();
  } finally {
    unmount();
    if (platform) Object.defineProperty(navigator, "platform", platform);
    else delete (navigator as { platform?: string }).platform;
  }
}

describe("useGlobalShortcuts select-all", () => {
  it("cancels Ctrl+A outside text entry and leaves it inside", () => {
    withPlatform("Win32", () => {
      assert.equal(cancelled("<div></div>"), true);
      assert.equal(cancelled("<div></div>", { repeat: true }), true);
      assert.equal(cancelled("<div></div>", { key: "ф", code: "KeyA" }), true);
      assert.equal(cancelled("<div></div>", { key: "q", code: "KeyA" }), false);
      assert.equal(cancelled('<input type="checkbox">'), true);
      assert.equal(cancelled("<select></select>"), true);
      assert.equal(cancelled("<select multiple></select>"), false);
      assert.equal(cancelled('<div contenteditable="false"></div>'), true);
      assert.equal(cancelled("<input>"), false);
      assert.equal(cancelled("<input>", { key: "ф", code: "KeyA" }), false);
      assert.equal(cancelled("<div></div>", { key: "a", code: "KeyQ" }), true);
      assert.equal(cancelled('<input type="date">'), true);
      assert.equal(cancelled('<input type="number">'), false);
      assert.equal(cancelled("<textarea></textarea>"), false);
      assert.equal(cancelled('<div contenteditable="true"></div>'), false);
      assert.equal(cancelled("<div></div>", { shiftKey: true }), false);
    });
  });

  it("uses Cmd+A on macOS", () => {
    withPlatform("MacIntel", () => {
      assert.equal(cancelled("<div></div>", { ctrlKey: false, metaKey: true }), true);
      assert.equal(cancelled("<div></div>"), false);
    });
  });
});

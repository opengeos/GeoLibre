import { act, render, useAppStore } from "./helpers/dom";
import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement } from "react";

// Loaded after the harness so its CSS imports and Vite globals are handled.
const { EndPresentation } =
  await import("../apps/geolibre-desktop/src/components/layout/toolbar/LazyDialogs");

it("ends every presentation when the presenter could not be loaded", () => {
  const { setStorymapPresenting } = useAppStore.getState();
  render(createElement(EndPresentation));
  for (const fromEditor of [true, false]) {
    act(() => {
      useAppStore.getState().setStorymapPanelOpen(false);
      setStorymapPresenting(true, fromEditor);
    });
    const { ui } = useAppStore.getState();
    assert.equal(ui.storymapPresenting, false);
    assert.equal(ui.storymapPanelOpen, fromEditor);
  }
});

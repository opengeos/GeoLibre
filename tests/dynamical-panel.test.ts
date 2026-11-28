import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { useAppStore } from "../packages/core/src/index";
import { maplibreDynamicalPlugin } from "../packages/plugins/src/plugins/maplibre-dynamical";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

describe("Dynamical panel", () => {
  it("cancels a pending point pick when the renderer changes", async () => {
    const { document, window } = parseHTML("<html><body></body></html>");
    const originalDocument = (globalThis as { document?: unknown }).document;
    const originalWindow = (globalThis as { window?: unknown }).window;
    Object.assign(globalThis, { document, window });
    // The panel assigns `select.value`, which linkedom exposes as a getter only.
    const selectProto = window.HTMLSelectElement.prototype;
    const selectValue = Object.getOwnPropertyDescriptor(selectProto, "value");
    Object.defineProperty(selectProto, "value", {
      configurable: true,
      get: selectValue?.get,
      set(next: string) {
        this.setAttribute("value", next);
      },
    });
    const originalFetch = globalThis.fetch;
    // The catalog is not under test: a failed load leaves the panel up with its status line.
    globalThis.fetch = (async () => new Response("", { status: 503 })) as typeof fetch;
    const originalRenderer = useAppStore.getState().primaryRenderer;

    const listeners = new Set<unknown>();
    const canvas = { style: { cursor: "" } };
    const map = {
      getCanvas: () => canvas,
      once: (type: string, listener: unknown) => {
        if (type === "click") listeners.add(listener);
      },
      off: (type: string, listener: unknown) => {
        if (type === "click") listeners.delete(listener);
      },
      // Deactivating clears the (absent) point marker.
      getLayer: () => undefined,
      getSource: () => undefined,
    };
    const container = document.createElement("div");
    document.body.append(container);
    const app = {
      registerRightPanel: (panel: { render: (el: HTMLElement) => void }) => {
        panel.render(container);
        return () => {};
      },
      openRightPanel: () => {},
      closeRightPanel: () => {},
      getMap: () => map,
    } as unknown as GeoLibreAppAPI;

    try {
      maplibreDynamicalPlugin.activate(app);
      const pickButton = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Pick a point on the map",
      ) as HTMLButtonElement | undefined;
      assert.ok(pickButton);

      pickButton.click();
      assert.equal(listeners.size, 1);
      assert.equal(canvas.style.cursor, "crosshair");
      assert.match(pickButton.textContent ?? "", /Esc to cancel/);

      useAppStore
        .getState()
        .setPrimaryRenderer(originalRenderer === "cesium" ? "maplibre" : "cesium");

      // The listener left the replaced map, and the button offers a fresh pick.
      assert.equal(listeners.size, 0);
      assert.equal(canvas.style.cursor, "");
      assert.equal(pickButton.textContent, "Pick a point on the map");
    } finally {
      maplibreDynamicalPlugin.deactivate?.(app);
      useAppStore.getState().setPrimaryRenderer(originalRenderer);
      globalThis.fetch = originalFetch;
      Object.assign(globalThis, { document: originalDocument, window: originalWindow });
    }
  });
});

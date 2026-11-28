import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { useAppStore } from "../packages/core/src/index";
import { maplibreDynamicalPlugin } from "../packages/plugins/src/plugins/maplibre-dynamical";
import type { GeoLibreAppAPI } from "../packages/plugins/src/types";

type ClickListener = (event: { lngLat: { lng: number; lat: number } }) => void;

/** A map stub with what the pick and the point marker touch, recording both. */
function fakeMap() {
  const clicks = new Set<ClickListener>();
  const sources = new Map<string, { data: unknown }>();
  const layers = new Set<string>();
  const canvas = { style: { cursor: "" } };
  return {
    clicks,
    sources,
    layers,
    canvas,
    getCanvas: () => canvas,
    isStyleLoaded: () => true,
    on: () => {},
    once: (type: string, listener: ClickListener) => {
      if (type === "click") clicks.add(listener);
    },
    off: (type: string, listener: ClickListener) => {
      if (type === "click") clicks.delete(listener);
    },
    /** Marker draws: a new source, or new data on the existing one. */
    markerWrites: 0,
    getSource(id: string) {
      const source = sources.get(id);
      return source && { ...source, setData: () => void (this.markerWrites += 1) };
    },
    addSource(id: string, source: { data: unknown }) {
      this.markerWrites += 1;
      sources.set(id, source);
    },
    removeSource: (id: string) => void sources.delete(id),
    getLayer: (id: string) => (layers.has(id) ? { id } : undefined),
    addLayer: (layer: { id: string }) => void layers.add(layer.id),
    removeLayer: (id: string) => void layers.delete(id),
  };
}

describe("Dynamical panel", () => {
  let restore: () => void = () => {};
  let container: HTMLElement;
  let maps: { current: ReturnType<typeof fakeMap> };
  let app: GeoLibreAppAPI;
  let otherRenderer: "maplibre" | "cesium";

  beforeEach(() => {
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
    otherRenderer = originalRenderer === "cesium" ? "maplibre" : "cesium";

    container = document.createElement("div");
    document.body.append(container);
    maps = { current: fakeMap() };
    app = {
      registerRightPanel: (panel: { render: (el: HTMLElement) => void }) => {
        panel.render(container);
        return () => {};
      },
      openRightPanel: () => {},
      closeRightPanel: () => {},
      getMap: () => maps.current,
    } as unknown as GeoLibreAppAPI;
    maplibreDynamicalPlugin.activate(app);

    restore = () => {
      maplibreDynamicalPlugin.deactivate?.(app);
      useAppStore.getState().setPrimaryRenderer(originalRenderer);
      globalThis.fetch = originalFetch;
      if (selectValue) Object.defineProperty(selectProto, "value", selectValue);
      else delete (selectProto as { value?: unknown }).value;
      Object.assign(globalThis, { document: originalDocument, window: originalWindow });
    };
  });

  afterEach(() => restore());

  const pickButton = (): HTMLButtonElement => {
    const button = Array.from(container.querySelectorAll("button")).find((candidate) =>
      /Pick a point on the map|Esc to cancel/.test(candidate.textContent ?? ""),
    ) as HTMLButtonElement | undefined;
    assert.ok(button);
    return button;
  };

  it("cancels a pending point pick when the renderer changes", () => {
    const map = maps.current;
    const button = pickButton();
    button.click();
    assert.equal(map.clicks.size, 1);
    assert.equal(map.canvas.style.cursor, "crosshair");
    assert.match(button.textContent ?? "", /Esc to cancel/);

    useAppStore.getState().setPrimaryRenderer(otherRenderer);

    // The listener left the replaced map, and the button offers a fresh pick.
    assert.equal(map.clicks.size, 0);
    assert.equal(map.canvas.style.cursor, "");
    assert.equal(button.textContent, "Pick a point on the map");
  });

  it("leaves the picked point to the restart a renderer swap brings, drawing nothing on the old map", () => {
    const before = maps.current;
    pickButton().click();
    const [click] = before.clicks;
    click({ lngLat: { lng: -81, lat: 48.9 } });
    assert.equal(before.layers.size, 1);
    const written = before.markerWrites;

    // The app's order: the store subscriber runs inside setPrimaryRenderer while the old map is
    // still the control map; the new map mounts afterwards.
    useAppStore.getState().setPrimaryRenderer(otherRenderer);
    assert.equal(before.markerWrites, written, "no marker drawn on the map being replaced");

    // Then the plugin manager restarts the plugin on the new map, as restoreProjectState does.
    maps.current = fakeMap();
    maplibreDynamicalPlugin.deactivate?.(app);
    maplibreDynamicalPlugin.activate(app);
    assert.equal(maps.current.sources.size, 0, "the restarted panel has no picked point");
    assert.equal(pickButton().textContent, "Pick a point on the map");
  });
});
